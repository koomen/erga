// Oracles for setup browser/tty prompts, Cloudflare removal, and first-deploy helpers:
//   - deploy/own/browser.ts
//   - deploy/own/remove.ts
//   - deploy/own/first.ts
// Imported by dev/oracles/deploy/deploy-own-facts.oracle.test.ts.

import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Arbitrary, Schema } from "effect";
import { type CloudflareEntry, entryOf, readConfig, writeConfig } from "../../../deploy/cli/config.ts";
import type { Fetch } from "../../../deploy/deployer/http.ts";
import { Cloudflare } from "../../../deploy/hosts/cloudflare/deployer/cloudflare-api.ts";
import { DEPLOYER_TAG, deployerName } from "../../../deploy/hosts/cloudflare/deployer.ts";
import { PAGES_RECORD } from "../../../deploy/hosts/cloudflare/pipeline.ts";
import { html, oidcSecret, openBrowser, openTerminal, step } from "../../../deploy/own/browser.ts";
import {
  accountsOf,
  adoptedEntry,
  adoptEntry,
  adminOn,
  autoOnCloudflare,
  databaseOf,
  makePagesAddress,
  moveDeploy,
  pageAnswers,
  type Query,
  queryOf,
  secretsFor,
  writeEntry,
  writeKeeps,
} from "../../../deploy/own/first.ts";
import { type Answers, noAnswers } from "../../../deploy/own/plan.ts";
import { removalText, removeOnCloudflare } from "../../../deploy/own/remove.ts";
import { DIR, putSecret, SSO_SECRET } from "../../../deploy/own/store.ts";
import { SSO } from "../../../shared/sign-in.ts";
import { defineOracle, differs, pass } from "../index.ts";

let browserLock: Promise<void> = Promise.resolve();
async function withBrowserLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const prev = browserLock;
  browserLock = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

function makeCfAnswers(overrides: Partial<Answers> = {}): Answers {
  return {
    ...noAnswers("app.example.com"),
    where: "cloudflare",
    account: "acc-1",
    pages: "pages.example.com",
    deploys: "local",
    ...overrides,
  };
}

function makeCfEntry(overrides: Partial<CloudflareEntry> = {}): CloudflareEntry {
  return {
    host: "app.example.com",
    repo: "github.com/example/erga",
    branch: "main",
    account: "acc-1",
    worker: "erga-app-example-com",
    database: "erga-app-example-com",
    app: { kind: "domain", zoneId: "z-app", zoneName: "example.com", hostname: "app.example.com" },
    pages: { kind: "zone", zoneId: "z-pages", zoneName: "pages.example.com" },
    vars: { PUBLIC_ORIGIN: "https://app.example.com" },
    ...overrides,
  };
}

const cfOk = (result: unknown) => new Response(JSON.stringify({ success: true, result }), { status: 200 });
const cfErr = (status: number, message: string) =>
  new Response(JSON.stringify({ success: false, errors: [{ code: 1000, message }] }), { status });

// ================================================================ 1. deploy/own/browser.ts

const BrowserHistorySchema = Schema.Struct({
  where: Schema.Literals(["aws", "cloudflare"]),
  putFailsFirst: Schema.Boolean,
});

defineOracle({
  id: "deploy.own.browser-step",
  owns: ["deploy/own/browser.ts"],
  law: {
    id: "deploy-own-browser-loopback-and-no-store",
    statement:
      "browser.ts serves setup forms exclusively on 127.0.0.1 with Cache-Control: no-store and escaped HTML, validates non-empty secrets and retries on storage failure without exposing secrets, resolves null on timeout, opens /dev/tty safely returning null/false when unavailable, and spawns platform open command.",
    authority: "deploy/own/browser.ts",
  },
  arbitrary: Arbitrary.schema(BrowserHistorySchema),
  histories: {
    fixedSeeds: [4301, 4302],
    runs: 6,
    fixed: [
      {
        name: "browser-aws-put-fails-then-saves",
        enters: ["br:html-tty", "br:step", "br:oidc-secret"],
        history: { where: "aws", putFailsFirst: true },
      },
      {
        name: "browser-cf-immediate-save",
        enters: ["br:html-tty", "br:step", "br:oidc-secret"],
        history: { where: "cloudflare", putFailsFirst: false },
      },
    ],
  },
  states: ["br:html-tty", "br:step", "br:oidc-secret"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const ok = await withBrowserLock(async () => {
          // 1. html() headers & status
          const r200 = html("<p>hi</p>");
          const r400 = html("bad", 400);
          const r200Text = await r200.text();
          const htmlOk =
            r200.status == 200 &&
            r400.status == 400 &&
            r200.headers.get("Content-Type") == "text/html; charset=utf-8" &&
            r200.headers.get("Cache-Control") == "no-store" &&
            r200Text.includes("<!doctype html>") &&
            r200Text.includes("<p>hi</p>");

          // 2. openTerminal injectable open function
          let openedArgs: [string, string] | null = null;
          const fdOk = openTerminal((p, f) => {
            openedArgs = [p, f];
            return 7;
          });
          const fdErr = openTerminal(() => {
            throw new Error("ENXIO");
          });
          const termOk = fdOk == 7 && openedArgs?.[0] == "/dev/tty" && openedArgs?.[1] == "w" && fdErr === null;

          // 3. openBrowser / askSecret / tellUser with Bun.spawn + Bun.spawnSync safely stubbed
          const origSpawn = Bun.spawn;
          const origSpawnSync = Bun.spawnSync;
          const spawned: string[][] = [];
          try {
            (Bun as unknown as { spawn: unknown }).spawn = (cmd: string[]) => {
              spawned.push(cmd);
              return {};
            };
            (Bun as unknown as { spawnSync: unknown }).spawnSync = () => ({
              success: true,
              stdout: Buffer.from("  typed-secret \n"),
            });
            openBrowser("https://example.com/setup");
            const expectedBin = process.platform == "darwin" ? "open" : "xdg-open";
            const spawnOk = spawned.length == 1 && spawned[0]![0] == expectedBin && spawned[0]![1] == "https://example.com/setup";
            if (htmlOk && termOk && spawnOk) observe("reach", "br:html-tty");

            // 4. step(): multi-request loopback + timeout null
            let stepUrl = "";
            let reqCount = 0;
            const stepResult = await step(
              async () => {
                reqCount++;
                if (reqCount == 1) return { res: new Response("first") };
                return { res: new Response("second"), end: "done-val" };
              },
              250,
              (u) => {
                stepUrl = u;
                void (async () => {
                  await fetch(u);
                  await fetch(u);
                })();
              }
            );
            const timedOut = await step(
              async () => ({ res: new Response("wait") }),
              15,
              () => {}
            );
            const stepOk = stepUrl.startsWith("http://127.0.0.1:") && reqCount == 2 && stepResult == "done-val" && timedOut === null;
            if (stepOk) observe("reach", "br:step");

            // 5. oidcSecret(): GET form, empty POST validation, optional put failure, valid POST save
            spawned.length = 0;
            const ans = makeCfAnswers({
              where: h.where as "aws" | "cloudflare",
              signIn: "sso",
              issuer: "https://idp.example.com/<script>",
              client: "cid&1",
            });
            let putAttempts = 0;
            let savedSecret = "";
            let getHtml = "";
            let emptyHtml = "";
            let failHtml = "";
            let doneBody = "";
            const oidcPromise = oidcSecret(
              ans,
              async (secret) => {
                putAttempts++;
                if (h.putFailsFirst && putAttempts == 1) throw new Error("KMS down");
                savedSecret = secret;
              },
              250
            );
            // Wait a microtask for Bun.serve + openBrowser(url)
            await Promise.resolve();
            const oidcUrl = spawned[0]?.[1] ?? "";
            if (oidcUrl) {
              getHtml = await (await fetch(oidcUrl)).text();
              const missingForm = new FormData();
              const missingHtml = await (await fetch(oidcUrl, { method: "POST", body: missingForm })).text();
              const emptyForm = new FormData();
              emptyForm.set("secret", "   ");
              emptyHtml = await (await fetch(oidcUrl, { method: "POST", body: emptyForm })).text();
              if (!missingHtml.includes("Type the client secret.")) emptyHtml = "";
              if (h.putFailsFirst) {
                const f1 = new FormData();
                f1.set("secret", "my-oidc-secret");
                failHtml = await (await fetch(oidcUrl, { method: "POST", body: f1 })).text();
              }
              const f2 = new FormData();
              f2.set("secret", "  my-oidc-secret  ");
              doneBody = await (await fetch(oidcUrl, { method: "POST", body: f2 })).text();
            }
            const oidcRes = await oidcPromise;
            const oidcOk =
              oidcUrl.startsWith("http://127.0.0.1:") &&
              oidcRes === "" &&
              savedSecret == "my-oidc-secret" &&
              getHtml.includes("cid&amp;1") &&
              getHtml.includes("&lt;script&gt;") &&
              !getHtml.includes("<script>") &&
              !getHtml.includes("#b42318") &&
              getHtml.includes('type="password"') &&
              getHtml.includes(h.where == "aws" ? "AWS Secrets Manager" : "Cloudflare") &&
              emptyHtml.includes("Type the client secret.") &&
              (!h.putFailsFirst || failHtml.includes("The secret was not saved: KMS down")) &&
              doneBody.includes("The client secret is saved.");
            if (oidcOk) observe("reach", "br:oidc-secret");
            return htmlOk && termOk && spawnOk && stepOk && oidcOk;
          } finally {
            (Bun as unknown as { spawn: unknown }).spawn = origSpawn;
            (Bun as unknown as { spawnSync: unknown }).spawnSync = origSpawnSync;
          }
        });
        observe("browser", { ok });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "browser")?.value;
    return differs("deploy-own-browser-loopback-and-no-store", "browser", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "xss-unescaped-issuer-caught",
      law: "deploy-own-browser-loopback-and-no-store",
      history: "browser-aws-put-fails-then-saves",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "browser" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});

// ================================================================ 2. deploy/own/remove.ts

const RemoveHistorySchema = Schema.Struct({
  dnsCase: Schema.Literals(["matching", "modified", "missing"]),
  hasDeployer: Schema.Boolean,
  bucketFails: Schema.Boolean,
  withZoneId: Schema.Boolean,
});

defineOracle({
  id: "deploy.own.remove-cloudflare",
  owns: ["deploy/own/remove.ts"],
  law: {
    id: "deploy-own-remove-preserves-foreign-resources",
    statement:
      "removalText describes exact resources to delete including optional pages DNS record; removeOnCloudflare removes only custom domains bound to this Worker, removes Erga's deployer before the Worker, deletes ONLY the exact PAGES_RECORD setup created (refusing user-modified DNS records), deletes D1 database and empty R2 bucket independently so one failure does not abort the rest.",
    authority: "deploy/own/remove.ts",
  },
  arbitrary: Arbitrary.schema(RemoveHistorySchema),
  histories: {
    fixedSeeds: [4303, 4304],
    runs: 8,
    fixed: [
      {
        name: "remove-matching-dns-with-deployer",
        enters: ["rm:text", "rm:dns-deleted", "rm:deployer-deleted"],
        history: { dnsCase: "matching", hasDeployer: true, bucketFails: false, withZoneId: true },
      },
      {
        name: "remove-modified-dns-preserved-bucket-fails",
        enters: ["rm:text", "rm:dns-preserved", "rm:bucket-skipped"],
        history: { dnsCase: "modified", hasDeployer: false, bucketFails: true, withZoneId: false },
      },
      {
        name: "remove-missing-dns",
        enters: ["rm:text", "rm:dns-missing"],
        history: { dnsCase: "missing", hasDeployer: false, bucketFails: false, withZoneId: true },
      },
    ],
  },
  states: ["rm:text", "rm:dns-deleted", "rm:dns-preserved", "rm:dns-missing", "rm:deployer-deleted", "rm:bucket-skipped"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const entry = makeCfEntry({
          pages: h.withZoneId
            ? { kind: "zone", zoneId: "z-pages", zoneName: "pages.example.com", domain: "p.pages.example.com" }
            : { kind: "zone", zoneName: "pages.example.com" },
        });
        const expectedRecord = h.withZoneId ? "*.p.pages.example.com" : "*.pages.example.com";
        const txtNull = removalText("app.example.com", null);
        const txtEntry = removalText("app.example.com", entry);
        const textOk =
          txtNull.includes("This deletes app.example.com:") &&
          !txtNull.includes("DNS record") &&
          txtEntry.includes(`DNS record ${expectedRecord} that setup made`);
        if (textOk) observe("reach", "rm:text");

        const calls: string[] = [];
        const dName = deployerName(entry.worker);
        const net: Fetch = (async (input, init) => {
          const u = new URL(String(input));
          const method = (init?.method ?? "GET").toUpperCase();
          const p = `${method} ${u.pathname}${u.search}`;
          calls.push(p);
          if (method == "GET" && u.pathname.endsWith("/workers/domains"))
            return cfOk([
              { id: "dom-mine", hostname: "app.example.com", service: entry.worker },
              { id: "dom-other", hostname: "app.example.com", service: "other-worker" },
            ]);
          if (method == "DELETE" && u.pathname.includes("/workers/domains/")) return cfOk({});
          if (method == "GET" && u.pathname.endsWith("/workers/scripts"))
            return cfOk(h.hasDeployer ? [{ id: dName, tags: [DEPLOYER_TAG] }] : []);
          if (method == "DELETE" && u.pathname.includes(`/workers/scripts/${dName}`)) return cfOk({});
          if (method == "DELETE" && u.pathname.includes(`/workers/scripts/${entry.worker}`))
            return h.dnsCase == "missing" ? cfErr(404, "not found") : cfOk({});
          if (method == "GET" && u.pathname == "/client/v4/zones") return cfOk([{ id: "z-resolved", name: "pages.example.com" }]);
          if (method == "GET" && u.pathname.endsWith("/dns_records")) {
            if (h.dnsCase == "missing") return cfOk([]);
            if (h.dnsCase == "modified")
              return cfOk([{ id: "dns-user", type: PAGES_RECORD.type, name: expectedRecord, content: "198.51.100.1" }]);
            return cfOk([
              { id: "dns-other", type: PAGES_RECORD.type, name: "other.pages.example.com", content: PAGES_RECORD.content },
              { id: "dns-setup", type: PAGES_RECORD.type, name: expectedRecord, content: PAGES_RECORD.content },
            ]);
          }
          if (method == "DELETE" && u.pathname.includes("/dns_records/")) return cfOk({});
          if (method == "GET" && u.pathname.endsWith("/d1/database"))
            return cfOk(h.dnsCase == "missing" ? [] : [{ uuid: "db-uuid-1", name: entry.database }]);
          if (method == "DELETE" && u.pathname.endsWith("/d1/database/db-uuid-1")) return cfOk({});
          if (method == "DELETE" && u.pathname.includes("/r2/buckets/"))
            return h.bucketFails ? cfErr(409, "bucket is not empty") : h.dnsCase == "missing" ? cfErr(404, "not found") : cfOk({});
          return cfOk({});
        }) as Fetch;

        const done: string[] = [];
        const skipped: Array<{ what: string; why: string }> = [];
        await removeOnCloudflare(new Cloudflare("tok", net), "app.example.com", entry, {
          done: (what) => done.push(what),
          skipped: (what, why) => skipped.push({ what, why }),
        });

        const domainOk =
          calls.some((c) => c.includes("DELETE") && c.includes("/workers/domains/dom-mine")) && !calls.some((c) => c.includes("dom-other"));
        const depIdx = calls.findIndex((c) => c.startsWith("DELETE") && c.includes(`/workers/scripts/${dName}?`));
        const workerIdx = calls.findIndex((c) => c.startsWith("DELETE") && c.includes(`/workers/scripts/${entry.worker}?`));
        const deployerOk = h.hasDeployer
          ? depIdx >= 0 && depIdx < workerIdx && done.some((d) => d.includes(dName))
          : depIdx < 0 && !done.some((d) => d.includes(dName));
        if (h.hasDeployer && deployerOk) observe("reach", "rm:deployer-deleted");

        let dnsOk = false;
        if (h.dnsCase == "matching") {
          dnsOk =
            calls.some((c) => c.includes("DELETE") && c.includes("/dns_records/dns-setup")) &&
            !calls.some((c) => c.includes("dns-other")) &&
            done.some((d) => d.includes(expectedRecord));
          if (dnsOk) observe("reach", "rm:dns-deleted");
        } else if (h.dnsCase == "modified") {
          dnsOk =
            !calls.some((c) => c.includes("DELETE") && c.includes("/dns_records/")) &&
            skipped.some((s) => s.why.includes("not as setup made it"));
          if (dnsOk) observe("reach", "rm:dns-preserved");
        } else {
          dnsOk = !calls.some((c) => c.includes("DELETE") && c.includes("/dns_records/")) && skipped.some((s) => s.why == "there is none");
          if (dnsOk) observe("reach", "rm:dns-missing");
        }

        const workerOk = done.some((d) => d.includes(`Worker ${entry.worker} deleted`));
        const dbOk =
          h.dnsCase == "missing"
            ? !calls.some((c) => c.startsWith("DELETE") && c.includes("/d1/database/"))
            : calls.some((c) => c.startsWith("DELETE") && c.includes("/d1/database/db-uuid-1")) &&
              done.some((d) => d.includes(`database ${entry.database} deleted`));
        const bucketOk = h.bucketFails
          ? skipped.some((s) => s.what.includes("bucket") && s.why.includes("bucket is not empty"))
          : done.some((d) => d.includes("bucket"));
        if (h.bucketFails && bucketOk) observe("reach", "rm:bucket-skipped");

        observe("remove", { ok: textOk && domainOk && deployerOk && workerOk && dnsOk && dbOk && bucketOk });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "remove")?.value;
    return differs("deploy-own-remove-preserves-foreign-resources", "remove", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "modified-dns-deleted-caught",
      law: "deploy-own-remove-preserves-foreign-resources",
      history: "remove-modified-dns-preserved-bucket-fails",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "remove" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});

// ================================================================ 3. deploy/own/first.ts

const FirstCaseSchema = Schema.Literals(["entry-secrets-adopt", "db-admin-accounts-keeps", "pages-auto-and-move-guards"]);
const FirstHistorySchema = Schema.Struct({
  kind: FirstCaseSchema,
  flag: Schema.Boolean,
});
type FirstHistory = typeof FirstHistorySchema.Type;

defineOracle({
  id: "deploy.own.first-helpers",
  owns: ["deploy/own/first.ts"],
  law: {
    id: "deploy-own-first-secrets-entries-accounts-pages",
    statement:
      "first.ts prevents overwriting AWS or differently-named Cloudflare entries in writeEntry, adopts remote Worker entries without overwriting spec repo/branch, generates SESSION_SECRET and SECRETS_KEY once without rotating held secrets, queries D1 admin/accounts/keeps safely (handling missing tables and writing DELETE+INSERT keeps), verifies pages answers with randomized subdomains, and refuses non-Cloudflare targets in makePagesAddress/moveDeploy.",
    authority: "deploy/own/first.ts",
  },
  arbitrary: Arbitrary.schema(FirstHistorySchema),
  histories: {
    fixedSeeds: [4305, 4306],
    runs: 8,
    fixed: [
      {
        name: "first-entry-secrets-adopt-with-spec",
        enters: ["f:entry", "f:secrets", "f:adopt"],
        history: { kind: "entry-secrets-adopt", flag: true },
      },
      {
        name: "first-entry-secrets-adopt-no-spec",
        enters: ["f:entry", "f:secrets", "f:adopt"],
        history: { kind: "entry-secrets-adopt", flag: false },
      },
      {
        name: "first-db-admin-accounts-keeps-keepable",
        enters: ["f:db-admin", "f:accounts-keeps"],
        history: { kind: "db-admin-accounts-keeps", flag: true },
      },
      {
        name: "first-db-admin-accounts-keeps-legacy",
        enters: ["f:db-admin", "f:accounts-keeps"],
        history: { kind: "db-admin-accounts-keeps", flag: false },
      },
      {
        name: "first-pages-auto-move-ok",
        enters: ["f:pages", "f:auto-move"],
        history: { kind: "pages-auto-and-move-guards", flag: true },
      },
      {
        name: "first-pages-auto-move-fail",
        enters: ["f:pages", "f:auto-move"],
        history: { kind: "pages-auto-and-move-guards", flag: false },
      },
    ],
  },
  states: ["f:entry", "f:secrets", "f:adopt", "f:db-admin", "f:accounts-keeps", "f:pages", "f:auto-move"],
  model: (h: FirstHistory) => ({ outcome: h.kind }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const dir = mkdtempSync(join(tmpdir(), "erga-first-oracle-"));
        const snap = (p: string) => {
          if (!existsSync(p)) return null;
          const s = statSync(p);
          return `${s.mtimeMs}:${s.size}`;
        };
        const realCfg = join(DIR, "config.json");
        const realSec = join(DIR, "secrets.json");
        const beforeCfg = snap(realCfg);
        const beforeSec = snap(realSec);
        let outcome = "bad";
        try {
          if (h.kind == "entry-secrets-adopt") {
            const ans = makeCfAnswers({
              signIn: h.flag ? "sso" : "",
              issuer: h.flag ? "https://idp.example.com" : "",
              client: h.flag ? "cid-1" : "",
            });
            const seen = {
              zones: ["example.com", "pages.example.com"],
              subdomain: "team",
              held: [],
              oidc: h.flag
                ? { authorize: "https://idp.example.com/a", token: "https://idp.example.com/t" }
                : ({ why: "discovery failed" } as const),
            };
            const dummyNet = (async () => cfOk({})) as unknown as Fetch;
            const cfg1 = writeEntry({ dir, answers: ans, seen, net: dummyNet, token: "t" });
            const e1 = entryOf(cfg1, "app.example.com") as CloudflareEntry | null;
            // Non-authorize oidc error object must be ignored (treated as null) even with signIn=sso
            const ssoErrCfg = writeEntry({
              dir,
              answers: makeCfAnswers({ signIn: "sso", issuer: "https://idp.example.com", client: "cid-1" }),
              seen: { ...seen, oidc: { why: "down" } },
              net: dummyNet,
              token: "t",
            });
            const ssoErrEntry = entryOf(ssoErrCfg, "app.example.com") as CloudflareEntry | null;
            const badOidcIgnored = Boolean(ssoErrEntry?.vars.SSO && !ssoErrEntry.vars.SSO.includes("undefined"));
            // Re-writing matching entry succeeds
            writeEntry({ dir, answers: ans, seen, net: dummyNet, token: "t" });

            // Different account / worker / database names each refused independently
            let mismatchCount = 0;
            for (const diff of [{ account: "other-acc" }, { worker: "custom-worker" }, { database: "custom-db" }]) {
              writeConfig(dir, { instances: [{ ...e1!, ...diff }] });
              try {
                writeEntry({ dir, answers: ans, seen, net: dummyNet, token: "t" });
              } catch (e) {
                if ((e as Error).message.includes("has an entry already, with the Worker")) mismatchCount++;
              }
            }
            const mismatchThrew = mismatchCount == 3;

            // Existing AWS entry refused
            writeConfig(dir, {
              instances: [
                {
                  host: "app.example.com",
                  repo: "org/erga",
                  branch: "main",
                  aws: {
                    account: "111122223333",
                    region: "us-west-2",
                    stack: "s",
                    bucket: "b",
                    machine: "i-1",
                    app: "app.example.com",
                    pages: { kind: "domain", domain: "pages.example.com" },
                  },
                  vars: {},
                },
              ],
            });
            let awsThrew = false;
            try {
              writeEntry({ dir, answers: ans, seen, net: dummyNet, token: "t" });
            } catch (e) {
              awsThrew = (e as Error).message.includes("has an entry already, on AWS");
            }
            const ssoOk = h.flag ? Boolean(e1?.vars.SSO?.includes("https://idp.example.com/a")) : !e1?.vars.SSO;
            const entryOk = Boolean(e1 && e1.account == "acc-1") && ssoOk && badOidcIgnored && mismatchThrew && awsThrew;
            if (entryOk) observe("reach", "f:entry");

            // secretsFor: generates once, no rotation, omits held secrets, passes SSO_SECRET unless held
            putSecret("app.example.com", SSO_SECRET, "oidc-sec-val", dir);
            const sec1 = secretsFor(dir, ans, []);
            const sec2 = secretsFor(dir, ans, []);
            const secHeld = secretsFor(dir, ans, ["SESSION_SECRET", SSO_SECRET]);
            const secAllHeld = secretsFor(dir, makeCfAnswers({ host: "fresh.example.com" }), ["SESSION_SECRET", "SECRETS_KEY"]);
            const secretsOk =
              sec1.SESSION_SECRET?.length == 64 &&
              sec1.SECRETS_KEY?.length == 64 &&
              sec1[SSO_SECRET] == "oidc-sec-val" &&
              sec2.SESSION_SECRET == sec1.SESSION_SECRET &&
              sec2.SECRETS_KEY == sec1.SECRETS_KEY &&
              !("SESSION_SECRET" in secHeld) &&
              !(SSO_SECRET in secHeld) &&
              secHeld.SECRETS_KEY == sec1.SECRETS_KEY &&
              Object.keys(secAllHeld).length == 0;
            if (secretsOk) observe("reach", "f:secrets");

            // adoptedEntry / adoptEntry: preserves spec repo/branch when spec exists, else takes answers' repo/branch
            const cfAccId = "0123456789abcdef0123456789abcdef";
            const remoteFacts = {
              account: cfAccId,
              worker: "erga-remote",
              database: "erga-remote-db",
              app: { kind: "domain", zoneName: "example.com", hostname: "app.example.com" },
              pages: { kind: "zone", zoneName: "pages.example.com" },
              vars: { PUBLIC_ORIGIN: "https://app.example.com" },
            };
            const specRow = JSON.stringify({
              repo: "github.com/custom/erga",
              branch: "release",
              target: {
                kind: "cloudflare",
                account: cfAccId,
                worker: "erga-remote",
                database: "erga-remote-db",
                app: { kind: "domain", zoneName: "example.com", hostname: "app.example.com" },
                pages: { kind: "zone", zoneName: "pages.example.com" },
              },
              settings: { PUBLIC_ORIGIN: "https://app.example.com" },
              secrets: [],
            });
            const adoptNet: Fetch = (async (input) => {
              const u = new URL(String(input));
              if (u.pathname == "/client/v4/accounts") return cfOk([{ id: cfAccId, name: "Org" }]);
              if (u.pathname.endsWith("/workers/domains")) return cfOk([{ id: "d1", hostname: "app.example.com", service: "erga-remote" }]);
              if (u.pathname.endsWith("/workers/scripts/erga-remote/deployments"))
                return cfOk({
                  deployments: [{ id: "dep-1", created_on: "2026-12-09T00:00:00Z", versions: [{ version_id: "ver-1", percentage: 100 }] }],
                });
              if (u.pathname.endsWith("/workers/scripts/erga-remote/versions/ver-1"))
                return cfOk({
                  resources: {
                    bindings: [
                      { type: "plain_text", name: "ERGA_VERSION", text: "aabbccddeeff" },
                      { type: "plain_text", name: "ERGA_DEPLOY", text: JSON.stringify(remoteFacts) },
                      { type: "d1", name: "DB", id: "db-1" },
                    ],
                  },
                });
              if (u.pathname.endsWith("/workers/scripts/erga-remote/settings"))
                return cfOk({
                  bindings: [
                    { type: "d1", name: "DB", database_id: "db-1" },
                    { type: "plain_text", name: "ERGA_DEPLOY", text: JSON.stringify(remoteFacts) },
                  ],
                });
              if (u.pathname.endsWith("/d1/database")) return cfOk([{ uuid: "db-1", name: "erga-remote-db" }]);
              if (u.pathname.endsWith("/d1/database/db-1/query"))
                return cfOk([{ success: true, results: h.flag ? [{ r: `erga:${Buffer.from(specRow).toString("hex")}` }] : [] }]);
              return cfOk([]);
            }) as Fetch;
            const adoptAns = makeCfAnswers({ repo: "github.com/my/erga", branch: "dev" });
            const peeked = await adoptedEntry({ answers: adoptAns, net: adoptNet, token: "t" });
            writeConfig(dir, { instances: [] });
            const adopted = await adoptEntry({ dir, answers: adoptAns, net: adoptNet, token: "t" });
            const adoptOk =
              peeked.repo == (h.flag ? "github.com/custom/erga" : "github.com/my/erga") &&
              peeked.branch == (h.flag ? "release" : "dev") &&
              adopted.repo == peeked.repo &&
              entryOf(readConfig(dir), "app.example.com")?.repo == peeked.repo;
            if (adoptOk) observe("reach", "f:adopt");
            if (entryOk && secretsOk && adoptOk) outcome = h.kind;
          } else if (h.kind == "db-admin-accounts-keeps") {
            let hasDb = true;
            let hasAdmin = h.flag;
            let d1Queries = 0;
            const cfNet: Fetch = (async (input, init) => {
              const u = new URL(String(input));
              const method = (init?.method ?? "GET").toUpperCase();
              if (u.pathname.endsWith("/settings")) {
                if (method != "GET") return cfErr(405, "bad method");
                return hasDb
                  ? cfOk({
                      bindings: [
                        { type: "d1", name: "OTHER", database_id: "wrong-db" },
                        { type: "d1", name: "DB", database_id: "db-uuid-42" },
                      ],
                    })
                  : cfErr(404, "not found");
              }
              if (u.pathname.includes("/d1/database/") && u.pathname.endsWith("/query")) {
                d1Queries++;
                return cfOk([{ success: true, results: hasAdmin ? [{ login: "ada" }] : [] }]);
              }
              return cfOk({});
            }) as Fetch;
            const cf = new Cloudflare("t", cfNet);
            const db1 = await databaseOf(cf, "/accounts/acc-1", "w1");
            const adm1 = await adminOn(cf, "/accounts/acc-1", "w1");
            const q = await queryOf(cf, "/accounts/acc-1", "w1", "check");
            const qRows = await q("SELECT 1", []);
            hasDb = false;
            const queriesBeforeMiss = d1Queries;
            const dbMiss = await databaseOf(cf, "/accounts/acc-1", "w1");
            const admMiss = await adminOn(cf, "/accounts/acc-1", "w1");
            const noQueryWhenNoDb = d1Queries == queriesBeforeMiss;
            let qMissThrew = false;
            try {
              await queryOf(cf, "/accounts/acc-1", "w1", "check");
            } catch (e) {
              qMissThrew = (e as Error).message.includes("binds no database (DB)");
            }
            const dbAdminOk =
              db1 == "db-uuid-42" &&
              adm1 == (h.flag ? "ada" : null) &&
              qRows.length == (h.flag ? 1 : 0) &&
              dbMiss === null &&
              admMiss === null &&
              noQueryWhenNoDb &&
              qMissThrew;
            if (dbAdminOk) observe("reach", "f:db-admin");

            // accountsOf: keepable true vs legacy missing people table + real error rethrown
            const fakeQuery: Query = async (sql, params) => {
              if (sql.includes("FROM users"))
                return [
                  { login: "ada", role: "admin" },
                  { login: "bob", role: "user" },
                ];
              if (sql.includes("FROM identities")) return params[0] == SSO ? [{ login: "ada" }] : [];
              if (sql.includes("FROM emails"))
                return params[0] == SSO
                  ? [
                      { login: "ada", email: "ada@example.com" },
                      { login: "ada", email: "ada@example.com" },
                    ]
                  : [];
              if (sql.includes("FROM people")) {
                if (params[0] != SSO) return [];
                if (!h.flag) throw new Error("no such table: people");
                return [{ login: "bob", handle: "bob@example.com" }];
              }
              return [];
            };
            const acc = await accountsOf(fakeQuery);
            let badErrThrew = false;
            try {
              await accountsOf(async () => {
                throw new Error("D1_INTERNAL_ERR");
              });
            } catch (e) {
              badErrThrew = (e as Error).message.includes("D1_INTERNAL_ERR");
            }

            // writeKeeps: DELETE then INSERT with exact params
            const writes: Array<{ sql: string; params: unknown[] }> = [];
            await writeKeeps(
              async (sql, params) => {
                writes.push({ sql, params });
                return [];
              },
              [{ login: "ada", email: "ada@example.com" }],
              1234567890
            );
            const accKeepsOk =
              acc.keepable === h.flag &&
              acc.accounts.length == 2 &&
              acc.accounts[0]!.login == "ada" &&
              acc.accounts[0]!.admin === true &&
              acc.accounts[0]!.sso === true &&
              acc.accounts[0]!.emails.join(",") == "ada@example.com" &&
              acc.accounts[0]!.keeps === null &&
              acc.accounts[1]!.admin === false &&
              acc.accounts[1]!.sso === false &&
              acc.accounts[1]!.keeps == (h.flag ? "bob@example.com" : null) &&
              badErrThrew &&
              writes.length == 2 &&
              writes[0]!.sql.startsWith("DELETE FROM people") &&
              writes[0]!.params[0] == SSO &&
              writes[0]!.params[1] == "ada" &&
              writes[0]!.params[2] == "ada@example.com" &&
              writes[1]!.sql.startsWith("INSERT INTO people") &&
              writes[1]!.params[1] == "ada@example.com" &&
              writes[1]!.params[3] == "user" &&
              writes[1]!.params[4] == 1234567890 &&
              writes[1]!.params[6] == "bun erga setup" &&
              writes[1]!.params[7] == "ada";
            if (accKeepsOk) observe("reach", "f:accounts-keeps");
            if (dbAdminOk && accKeepsOk) outcome = h.kind;
          } else {
            // pages-auto-and-move-guards (set ERGA_DEPLOY_MOCK=1 so pageAnswers uses zero-delay Schedule)
            const prevMock = process.env.ERGA_DEPLOY_MOCK;
            process.env.ERGA_DEPLOY_MOCK = "1";
            try {
              const seenUrls: string[] = [];
              const seenRedirects: (string | undefined)[] = [];
              let tries = 0;
              const pageNet: Fetch = (async (input, init) => {
                seenUrls.push(String(input));
                seenRedirects.push(init?.redirect);
                tries++;
                if (h.flag) return tries == 1 ? new Response("500", { status: 500 }) : new Response("ok", { status: 200 });
                throw new Error("DNS ENOTFOUND");
              }) as Fetch;
              const ans = await pageAnswers(pageNet, "pages.example.com");
              const pageAnsOk = h.flag
                ? ans === null &&
                  seenUrls.length == 2 &&
                  seenUrls[0] != seenUrls[1] &&
                  seenRedirects.every((r) => r == "manual") &&
                  seenUrls.every((u) => /^https:\/\/check-[0-9a-f]{8}\.pages\.example\.com\/erga-loader$/.test(u))
                : typeof ans == "string" && ans.includes("DNS ENOTFOUND");

              // makePagesAddress: missing entry throws; valid Cloudflare entry creates record/route and checks page
              writeConfig(dir, { instances: [] });
              let missingPagesThrew = false;
              try {
                await makePagesAddress({ cf: new Cloudflare("t", pageNet), net: pageNet }, dir, "app.example.com");
              } catch (e) {
                missingPagesThrew = (e as Error).message.includes("names no Cloudflare domain");
              }

              writeConfig(dir, { instances: [makeCfEntry()] });
              const cfPagesNet: Fetch = (async (input) => {
                const u = new URL(String(input));
                if (u.pathname.endsWith("/dns_records"))
                  return cfOk([
                    { id: "r1", type: PAGES_RECORD.type, name: "*.pages.example.com", content: PAGES_RECORD.content, proxied: true },
                  ]);
                if (u.pathname.endsWith("/workers/routes"))
                  return cfOk([{ id: "rt1", pattern: "*.pages.example.com/*", script: "erga-app-example-com" }]);
                return cfOk({});
              }) as Fetch;
              let makeRes: string | null = "uncalled";
              const okLoaderNet: Fetch = (async () => new Response("ok", { status: 200 })) as unknown as Fetch;
              makeRes = await makePagesAddress({ cf: new Cloudflare("t", cfPagesNet), net: okLoaderNet }, dir, "app.example.com");
              const pagesOk = pageAnsOk && missingPagesThrew && makeRes === null;
              if (pagesOk) observe("reach", "f:pages");

              // autoOnCloudflare + moveDeploy missing/AWS entry refusal
              const autoNet: Fetch = (async (input) => {
                const u = new URL(String(input));
                if (u.pathname.endsWith("/settings")) return cfOk({ bindings: [{ type: "d1", name: "DB", database_id: "db-auto" }] });
                if (u.pathname.endsWith("/d1/database/db-auto/query")) return cfOk([{ success: true, results: [] }]);
                return cfOk({});
              }) as Fetch;
              const autoMode = await autoOnCloudflare(
                new Cloudflare("t", autoNet),
                { account: "acc-1", worker: "w1" },
                h.flag ? "commits" : "releases"
              );
              writeConfig(dir, { instances: [] });
              let moveNoEntryThrew = false;
              try {
                await moveDeploy({
                  dir,
                  answers: makeCfAnswers(),
                  net: autoNet,
                  token: "t",
                  change: { vars: ["SSO"], pages: null },
                });
              } catch (e) {
                moveNoEntryThrew = (e as Error).message.includes("has no entry on Cloudflare");
              }
              const autoMoveOk = autoMode == (h.flag ? "commits" : "releases") && moveNoEntryThrew;
              if (autoMoveOk) observe("reach", "f:auto-move");
              if (pagesOk && autoMoveOk) outcome = h.kind;
            } finally {
              if (prevMock === undefined) delete process.env.ERGA_DEPLOY_MOCK;
              else process.env.ERGA_DEPLOY_MOCK = prevMock;
            }
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
        const realUntouched =
          Boolean(process.env.ERGA_NO_REAL_ERGA && resolve(process.env.ERGA_NO_REAL_ERGA) == resolve(DIR)) &&
          snap(realCfg) == beforeCfg &&
          snap(realSec) == beforeSec;
        observe("first", { outcome: realUntouched ? outcome : "touched-real-erga" });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "first")?.value;
    return differs("deploy-own-first-secrets-entries-accounts-pages", "first", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "secret-rotation-caught",
      law: "deploy-own-first-secrets-entries-accounts-pages",
      history: "first-entry-secrets-adopt-with-spec",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "first" ? { ...o, value: { outcome: "bad" } } : o)),
    },
  ],
});
