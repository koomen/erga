// Boundary & invariant checks for PageLlm/PageLlmCall & Sites in lists-activity-sites-laws.ts.

import * as Effect from "effect/Effect";
import { DAY_MS, dayOf } from "../../../server/directory/activity.ts";
import { Directory } from "../../../server/directory/directory.ts";
import type { Sql } from "../../../server/directory/model.ts";
import { callStep, countedTokens, reserve } from "../../../server/directory/page-llm-call.ts";
import {
  ADMIN_OFF,
  costOf,
  dayStart,
  modelOff,
  monthStart,
  PAGE_LLM_LIMITS,
  PAGE_LLM_PRICES,
  PageLlm,
  underLimit,
} from "../../../server/directory/page-llm.ts";
import type { Platform } from "../../../server/platform.ts";
import { addressesOf, fileOf, NOT_FOUND, REDIRECTS, redirectOf } from "../../../server/sites/addresses.ts";
import { domainName, domainNamed, domainOf, domainsOf, ERGA, ergaName, sitesOf, unpublishRemoved } from "../../../server/sites/domains.ts";
import { decide, isLivePage, isServed, KEEP_MS, kept, settle, STALE_MAX_MS, tagOf, type Served } from "../../../server/sites/snapshot.ts";
import { FREE, statusOf, step, type Site } from "../../../server/sites/state.ts";
import { MODELS } from "../../../shared/models.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";

function check(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

// ============================================================================
// 2. PageLlm & PageLlmCall boundaries
// ============================================================================

export async function checkPageLlmBoundaries(): Promise<void> {
  // Constants, modelOff, costOf across every price entry + unknown + Object.prototype guard
  check(ADMIN_OFF.length > 0 && modelOff("haiku").includes(MODELS.haiku.label), "ADMIN_OFF and modelOff check");
  for (const [m, p] of Object.entries(PAGE_LLM_PRICES)) {
    const got = costOf(m, 1_000_000, 1_000_000);
    const exp = p.input + p.output;
    check(Math.abs(got - exp) < 1e-9, `costOf(${m}) mismatch: ${got} vs ${exp}`);
  }
  const highestIn = Math.max(...Object.values(PAGE_LLM_PRICES).map((p) => p.input));
  const highestOut = Math.max(...Object.values(PAGE_LLM_PRICES).map((p) => p.output));
  check(Math.abs(costOf("unknown-model", 1_000_000, 0) - highestIn) < 1e-9, "unknown model input uses HIGHEST");
  check(Math.abs(costOf("unknown-model", 0, 1_000_000) - highestOut) < 1e-9, "unknown model output uses HIGHEST");
  check(Math.abs(costOf("toString", 1_000_000, 1_000_000) - (highestIn + highestOut)) < 1e-9, "costOf Object.hasOwn guards prototype keys");

  // dayStart & monthStart exact boundaries
  check(dayStart(0) === 0 && dayStart(DAY_MS - 1) === 0 && dayStart(DAY_MS) === DAY_MS, "dayStart non-negative boundaries");
  check(dayStart(-1) === -DAY_MS && dayStart(-DAY_MS) === -DAY_MS && dayStart(-DAY_MS - 1) === -2 * DAY_MS, "dayStart negative boundaries");
  check(monthStart(Date.UTC(2024, 1, 29, 23, 59, 59, 999)) === Date.UTC(2024, 1, 1), "monthStart leap-year Feb 29");
  check(monthStart(Date.UTC(2026, 0, 1, 0, 0, 0)) === Date.UTC(2026, 0, 1), "monthStart Jan 1 midnight");
  check(monthStart(Date.UTC(2026, 11, 31, 23, 59, 59)) === Date.UTC(2026, 11, 1), "monthStart Dec 31");

  // underLimit all 4 boundary corners
  const lim = PAGE_LLM_LIMITS.guest;
  check(underLimit({ requests: lim.requests - 1, tokens: lim.tokens - 1 }, lim), "underLimit below both");
  check(!underLimit({ requests: lim.requests, tokens: lim.tokens - 1 }, lim), "underLimit at requests limit");
  check(!underLimit({ requests: lim.requests - 1, tokens: lim.tokens }, lim), "underLimit at tokens limit");
  check(!underLimit({ requests: lim.requests, tokens: lim.tokens }, lim), "underLimit at both limits");

  // page-llm-call.ts: reserve, callStep, countedTokens across all states & transitions
  check(
    reserve(0, 100).input === 0 && reserve(1, 100).input === 1 && reserve(4, 100).input === 1 && reserve(5, 100).input === 2,
    "reserve ceil(/4)"
  );
  const started = { state: "started" as const, reserved: { input: 10, output: 20 } };
  check(countedTokens(started).input === 10 && countedTokens(started).output === 20, "countedTokens(started)");
  const finished = callStep(started, { type: "answered", used: { input: 3, output: 7 } });
  check(finished.state === "finished" && countedTokens(finished).input === 3 && countedTokens(finished).output === 7, "started->finished");
  check(callStep(finished, { type: "answered", used: { input: 99, output: 99 } }) === finished, "finished ignores answered");
  check(callStep(finished, { type: "failed" }) === finished, "finished ignores failed");
  const failed = callStep(started, { type: "failed" });
  check(
    failed.state === "failed" && countedTokens(failed).input === 10 && countedTokens(failed).output === 20,
    "started->failed keeps reservation"
  );
  check(callStep(failed, { type: "answered", used: { input: 1, output: 1 } }) === failed, "failed ignores answered");
  check(callStep(failed, { type: "failed" }) === failed, "failed ignores failed");

  // PageLlm SQL methods
  const sql = memory();
  const dir = new Directory(sql, { admins: ["root"] });
  const root = { login: "root", admin: true };
  await Effect.runPromise(dir.users.add(root, "ada"));
  const llm = new PageLlm(sql);

  // setting/set: missing doc, default doc, on+all, off+signed_in
  const missingSet = await llm.setting("missing0");
  check(!missingSet.on && missingSet.model === null && missingSet.who === "signed_in", "missing doc setting defaults off/null/signed_in");
  await sql.run("INSERT INTO documents (id, owner, slug, title, created) VALUES ('pllm0001', 'ada', 'p1', 'P1', 1)");
  await sql.run("INSERT INTO documents (id, owner, slug, title, created) VALUES ('pllm0002', 'ada', 'p2', 'P2', 2)");
  const initSet = await llm.setting("pllm0001");
  check(!initSet.on && initSet.model === null && initSet.who === "signed_in", "new doc setting defaults off/null/signed_in");
  await llm.set("pllm0001", { on: true, model: "sonnet", who: "all" });
  const onSet = await llm.setting("pllm0001");
  check(onSet.on && onSet.model === "sonnet" && onSet.who === "all", "set on/sonnet/all");
  await llm.set("pllm0001", { on: false, model: "haiku", who: "signed_in" });
  const offSet = await llm.setting("pllm0001");
  check(!offSet.on && offSet.model === "haiku" && offSet.who === "signed_in", "set off/haiku/signed_in");

  // start(): KEEP_MS (32 days) pruning boundary, strict budget `<`, unknown model HIGHEST in SQL, prior-day exclusion
  const baseDay = Date.UTC(2026, 10, 10, 12, 0, 0);
  const keepMs = 32 * DAY_MS;
  await sql.run(
    "INSERT INTO page_llm_use (id, login, doc_id, model, at, input_tokens, output_tokens, state) VALUES ('old-drop', 'ada', 'pllm0001', 'haiku', ?1, 10, 10, 'finished')",
    baseDay - keepMs - 1
  );
  await sql.run(
    "INSERT INTO page_llm_use (id, login, doc_id, model, at, input_tokens, output_tokens, state) VALUES ('old-keep', 'ada', 'pllm0001', 'haiku', ?1, 10, 10, 'finished')",
    baseDay - keepMs
  );
  // Previous day spend ($10) must NOT block today's $0.50 budget
  await sql.run(
    "INSERT INTO page_llm_use (id, login, doc_id, model, at, input_tokens, output_tokens, state) VALUES ('prev-day', 'ada', 'pllm0001', 'sonnet', ?1, 0, 1000000, 'finished')",
    dayStart(baseDay) - 1
  );

  // haiku 1,000,000 output tokens costs exact $0.50 -> budget=0.50 allows first (0 < 0.50), rejects second (0.50 < 0.50 is false), allows budget=0.5001
  const c1 = await llm.start({
    login: "ADA",
    docId: "pllm0001",
    model: "haiku",
    now: baseDay,
    reserved: { input: 0, output: 1_000_000 },
    budget: 0.5,
  });
  check(c1 !== null, "first call under budget 0.50 must start");
  // Verify exact KEEP_MS pruning: old-drop deleted, old-keep preserved!
  const remaining = (await sql.all<{ id: string }>("SELECT id FROM page_llm_use WHERE id IN ('old-drop', 'old-keep')")).map((r) => r.id);
  check(remaining.join(",") === "old-keep", "start() prunes at < now - 32*DAY_MS and keeps exact boundary");

  const cBlocked = await llm.start({
    login: "ada",
    docId: "pllm0001",
    model: "haiku",
    now: baseDay + 1,
    reserved: { input: 0, output: 10 },
    budget: 0.5,
  });
  check(cBlocked === null, "exact spend === budget must be rejected (strict <)");

  // Unknown model uses HIGHEST in SQL COST_SQL ($80/M output -> 100k output = $8.00)
  const cUnk = await llm.start({
    login: "ip:guest1",
    docId: "pllm0002",
    model: "grok",
    now: baseDay + 10,
    reserved: { input: 0, output: 100_000 },
    budget: 1,
  });
  check(cUnk !== null, "call starts when existing spend ($0.50) < budget ($1)");
  // Now today's spend is $0.50 + $8.00 = $8.50
  const cUnkBlocked = await llm.start({
    login: "ada",
    docId: "pllm0002",
    model: "haiku",
    now: baseDay + 20,
    reserved: { input: 0, output: 10 },
    budget: 8.5,
  });
  check(cUnkBlocked === null, "unknown model SQL cost must count at HIGHEST ($8.00)");

  // write(): finished for user -> writes activity_days under login; zero input skips in:server; guest writes under ''; failed writes nothing; second write is no-op!
  await llm.write(c1!, { state: "finished", used: { input: 0, output: 500 } });
  // Second write on finished call must be ignored completely (state != 'started')
  await llm.write(c1!, { state: "finished", used: { input: 9999, output: 9999 } });
  const c1Act = await sql.all<{ login: string; metric: string; n: number; day: number }>(
    "SELECT login, metric, n, day FROM activity_days WHERE login = 'ada'"
  );
  check(
    c1Act.length === 1 && c1Act[0]!.metric === "out:server" && c1Act[0]!.n === 500 && c1Act[0]!.day === dayOf(baseDay),
    "write(finished) logs only >0 metrics once to user's activity_days"
  );

  // Guest finished call writes to activity_days under '' (not in users)
  await llm.write(cUnk!, { state: "finished", used: { input: 100, output: 200 } });
  const guestAct = await sql.all<{ metric: string; n: number }>("SELECT metric, n FROM activity_days WHERE login = '' ORDER BY metric");
  check(
    guestAct.length === 2 &&
      guestAct[0]!.metric === "in:server" &&
      guestAct[0]!.n === 100 &&
      guestAct[1]!.metric === "out:server" &&
      guestAct[1]!.n === 200,
    "guest finished call writes in:server & out:server under login=''"
  );

  // Failed call updates page_llm_use with counted tokens and writes NOTHING to activity_days
  const cFail = await llm.start({
    login: "ada",
    docId: "pllm0001",
    model: "sonnet",
    now: baseDay + 30,
    reserved: { input: 400, output: 600 },
    budget: 100,
  });
  check(cFail !== null, "sonnet call starts");
  await llm.write(cFail!, { state: "failed", counted: { input: 400, output: 600 } });
  await llm.write(cFail!, { state: "finished", used: { input: 50, output: 50 } }); // must be ignored (already failed)
  const adaActAfterFail = await sql.all<{ n: number }>("SELECT n FROM activity_days WHERE login = 'ada'");
  check(adaActAfterFail.length === 1 && adaActAfterFail[0]!.n === 500, "failed call and subsequent write must not add to activity_days");

  // used() & usedByGuests() exact sliding-window boundary (at > now - hour)
  // c1 at baseDay (500 tok), cUnk at baseDay+10 (300 tok, ip:guest1), cFail at baseDay+30 (1000 tok, ada)
  const atBoundary = baseDay + PAGE_LLM_LIMITS.hour; // c1 at baseDay is EXCLUDED (not > since), cUnk & cFail INCLUDED!
  const uAllAt = await llm.used(atBoundary);
  check(uAllAt.requests === 2 && uAllAt.tokens === 1300, "used() excludes exact at === now - hour");
  const uAllBefore = await llm.used(atBoundary - 1);
  check(uAllBefore.requests === 3 && uAllBefore.tokens === 1800, "used() includes at === now - hour + 1");
  const uAda = await llm.used(atBoundary - 1, "ADA");
  check(uAda.requests === 2 && uAda.tokens === 1500, "used(now, login) lowercases login");
  // Add non-guest login that merely contains 'ip:' to verify prefix match 'ip:%'
  await llm.start({
    login: "xip:fake",
    docId: "pllm0002",
    model: "haiku",
    now: baseDay + 40,
    reserved: { input: 0, output: 0 },
    budget: 100,
  });
  const uGuests = await llm.usedByGuests(atBoundary);
  check(uGuests.requests === 1 && uGuests.tokens === 300, "usedByGuests counts only login LIKE 'ip:%' inside window");
  const uGuestsAfter = await llm.usedByGuests(baseDay + 10 + PAGE_LLM_LIMITS.hour);
  check(uGuestsAfter.requests === 0 && uGuestsAfter.tokens === 0, "usedByGuests excludes exact boundary");

  // usedSince(): at >= since boundary, multi-model merge on same doc, cost DESC then calls DESC tie-break, empty range
  // Add a 0-token doc to test equal-cost tie-break by calls DESC
  await llm.start({ login: "ada", docId: "tie00001", model: "haiku", now: baseDay + 50, reserved: { input: 0, output: 0 }, budget: 100 });
  await llm.start({ login: "ada", docId: "tie00002", model: "haiku", now: baseDay + 51, reserved: { input: 0, output: 0 }, budget: 100 });
  await llm.start({ login: "ada", docId: "tie00002", model: "haiku", now: baseDay + 52, reserved: { input: 0, output: 0 }, budget: 100 });

  const sinceExact = await llm.usedSince(baseDay);
  // pllm0001 has c1 (haiku 0/500 = $0.00025) + cFail (sonnet 400/600 = $0.0068) = 2 calls, 400 in, 1100 out, $0.00705
  // pllm0002 has cUnk (grok 100/200 = $0.0176) + xip (haiku 0/0 = $0) = 2 calls, 100 in, 200 out, $0.0176
  // tie00002 has 2 calls $0; tie00001 has 1 call $0
  check(sinceExact.since === baseDay && sinceExact.docs.length === 4, "usedSince includes exact at === since and merges models per doc");
  check(
    sinceExact.docs.map((d) => d.docId).join(",") === "pllm0002,pllm0001,tie00002,tie00001",
    "usedSince sorts by cost DESC then calls DESC"
  );
  const d1 = sinceExact.docs[1]!;
  check(d1.calls === 2 && d1.input === 400 && d1.output === 1100, "multi-model doc totals merged accurately");
  const expTotalCost = costOf("grok", 100, 200) + costOf("haiku", 0, 500) + costOf("sonnet", 400, 600);
  check(
    Math.abs(sinceExact.cost - expTotalCost) < 1e-12 && sinceExact.calls === 7 && sinceExact.input === 500 && sinceExact.output === 1300,
    "usedSince total sums all docs"
  );

  const sinceEmpty = await llm.usedSince(baseDay + 1000);
  check(
    sinceEmpty.calls === 0 && sinceEmpty.input === 0 && sinceEmpty.output === 0 && sinceEmpty.cost === 0 && sinceEmpty.docs.length === 0,
    "usedSince empty range"
  );

  // Synthetic empty/undefined rows verify ?? 0 fallbacks on used, usedByGuests, usedSince (avoid NaN)
  const emptyLlm = new PageLlm({
    all: async (q: string) => (q.includes("GROUP BY") ? [{ doc: "d1", model: "haiku", n: 1, i: undefined, o: undefined }] : []),
    run: async () => {},
    batch: async () => {},
  } as unknown as Sql);
  const eu = await emptyLlm.used(baseDay);
  const eg = await emptyLlm.usedByGuests(baseDay);
  const es = await emptyLlm.usedSince(baseDay);
  check(
    eu.requests === 0 && eu.tokens === 0 && eg.requests === 0 && eg.tokens === 0 && es.input === 0 && es.output === 0,
    "PageLlm null/undefined SQL fallbacks stay 0 (not NaN)"
  );
}

// ============================================================================
// 3. Sites Addresses, Domains, Snapshot & State boundaries
// ============================================================================

export async function checkSitesRoutingStateBoundaries(): Promise<void> {
  checkAddressesBoundaries();
  await checkDomainsBoundaries();
  checkSnapshotBoundaries();
  checkStateBoundaries();
}

function checkAddressesBoundaries(): void {
  check(REDIRECTS === "_redirects" && NOT_FOUND === "404.html", "addresses constants");
  check(addressesOf(null).redirects.length === 0 && addressesOf("").redirects.length === 0, "addressesOf null/empty");

  // Parsing: \r\n, inline comments, default 301, all 5 valid statuses, invalid statuses, bad from/to, safeTo checks
  const raw = [
    "# leading comment",
    "   ",
    "/def /target # default 301 + inline comment",
    "/s302 /t302 302",
    "/s303 /t303 303",
    "/s307 /t307 307",
    "/s308 /t308 308",
    "/http http://example.com/a 301",
    "/https HTTPS://example.com/b?x=1 302",
    "/badstatus /x 200",
    "/badstatus2 /x 304",
    "/nanstatus /x nope",
    "noslash /x 301",
    "/onlyfrom",
    "/proto //evil.com/x 301",
    "/bslash /\\evil.com 301",
    "/js javascript:alert(1) 301",
    "/ftp ftp://example.com/a 301",
    "/emptyhost https:///bad 301",
    "/ctrl /ok\x00bad 301",
    "/ctrl2 /ok\x1f 301",
    "/del /ok\x7f 301",
    "/go/* /:splat 302",
    "/go/* /fallback 301",
    "/fixed /dest?keep=1 302",
  ].join("\r\n");

  const site = addressesOf(raw);
  check(site.redirects.length === 10, `expected 10 valid redirect rules, got ${site.redirects.length}`);
  check(site.redirects[0]!.status === 301 && site.redirects[0]!.to === "/target", "default status 301 + inline comment stripped");
  check(
    site.redirects
      .slice(1, 5)
      .map((r) => r.status)
      .join(",") === "302,303,307,308",
    "all valid 3xx statuses accepted"
  );

  // redirectOf: exact, trailing slash, non-match, query preservation vs already-has-?, post-splat safeTo guard!
  check(redirectOf(site, "/def", "?q=1")?.to === "/target?q=1", "exact match appends search");
  check(redirectOf(site, "/def/", "?q=1")?.to === "/target?q=1", "trailing slash matches exact rule");
  check(redirectOf(site, "/def/extra", "") === null, "exact rule does not match subpath");
  check(redirectOf(site, "/fixed", "?extra=2")?.to === "/dest?keep=1", "to with existing ? does not append request search");
  check(redirectOf(site, "/go/ok", "?a=1")?.to === "/ok?a=1", "safe splat matches first rule");
  // Open-redirect guard after :splat substitution: /go//evil.com -> //evil.com fails safeTo -> falls through to /fallback!
  const openRedir1 = redirectOf(site, "/go//evil.com", "?k=1");
  check(openRedir1?.to === "/fallback?k=1" && openRedir1.status === 301, "post-splat //evil.com blocked by safeTo");
  const openRedir2 = redirectOf(site, "/go/\\evil.com", "");
  check(openRedir2?.to === "/fallback" && openRedir2.status === 301, "post-splat /\\evil.com blocked by safeTo");
  check(redirectOf(site, "/go", "") === null, "splat /go/* does not match /go without trailing slash");

  // fileOf: precedence, trailing slash, folder redirect, encoding, traversal, control chars, _redirects
  const files = new Set([
    "index.html",
    "exact",
    "exact.html",
    "exact/index.html",
    "about.html",
    "about/index.html",
    "blog/index.html",
    "hello world.html",
    "file..name.html",
    "_redirects",
    "sub/_redirects",
  ]);
  const has = (p: string) => files.has(p);
  check((fileOf(has, "/") as { file: string } | null)?.file === "index.html", "fileOf(/) -> index.html");
  check((fileOf(has, "/blog/") as { file: string } | null)?.file === "blog/index.html", "fileOf(/blog/) -> blog/index.html");
  check((fileOf(has, "/blog") as { slash: string } | null)?.slash === "/blog/", "fileOf(/blog) -> slash redirect");
  check(fileOf(has, "/missing/") === null && fileOf(has, "/missing") === null, "missing folder/file -> null");
  check((fileOf(has, "/exact") as { file: string } | null)?.file === "exact", "exact file beats .html and folder");
  check((fileOf(has, "/about") as { file: string } | null)?.file === "about.html", ".html beats folder/index.html");
  check((fileOf(has, "///about") as { file: string } | null)?.file === "about.html", "leading slashes stripped");
  check((fileOf(has, "/hello%20world") as { file: string } | null)?.file === "hello world.html", "percent-decoded path works");
  check((fileOf(has, "/file..name") as { file: string } | null)?.file === "file..name.html", "double dots inside filename allowed");
  check((fileOf(has, "/sub/_redirects") as { file: string } | null)?.file === "sub/_redirects", "only root _redirects blocked");

  for (const bad of [
    "/_redirects",
    "/%5fredirects",
    "/..",
    "/.",
    "/a/../index.html",
    "/a/./index.html",
    "/a/%2e%2e/index.html",
    "/a/%2e/index.html",
    "/a\\b",
    "/a%5cb",
    "/a%00b",
    "/a%1fb",
    "/a%7fb",
    "/%E0%A4%A",
  ]) {
    check(fileOf(() => true, bad) === null, `fileOf must reject unsafe path ${bad} even when backend has every path`);
  }
}

async function checkDomainsBoundaries(): Promise<void> {
  const statusCalls: string[] = [];
  const unlinkCalls: string[] = [];
  const forgotCalls: string[] = [];
  const platform = {
    deploy: { domains: ["a.example.com", "b.example.com"], app: "app.example.com" },
    directory: {
      removedDomains: async () => ["", "nodot", "a.example.com", "empty.example.com", "stale.example.com"],
      forgetRemovedDomain: async (d: string) => void forgotCalls.push(d),
    },
    site: (d: string) => ({
      status: async () => {
        statusCalls.push(d);
        return {
          state: d === "stale.example.com" || d === ERGA ? "published" : "free",
          doc: d === "stale.example.com" ? "doc-stale" : d === ERGA ? "doc-erga" : null,
          bars: d === ERGA,
          live: null,
          error: null,
          by: null,
          linked: null,
        };
      },
      unlink: async (doc: string) => void unlinkCalls.push(`${d}:${doc}`),
    }),
  } as unknown as Platform;

  check(domainsOf(platform).join("|") === "|a.example.com|b.example.com", "domainsOf order");
  check(domainOf(platform, new URL("https://a.example.com:8443/p")) === "a.example.com", "domainOf custom ignores port");
  check(domainOf(platform, new URL("https://other.example.com/p")) === ERGA, "domainOf unknown -> ERGA");

  check(ergaName(platform, "https://app.example.com:8787/x") === "app.example.com:8787", "ergaName uses origin host with port");
  check(ergaName(platform) === "app.example.com", "ergaName falls back to deploy.app");
  const barePlatform = { deploy: { domains: [] } } as unknown as Platform;
  check(ergaName(barePlatform) === "erga", "ergaName falls back to 'erga' when app unset");

  check(domainName(ERGA, "app.example.com:8787") === "app.example.com:8787", "domainName(ERGA)");
  check(domainName("b.example.com", "app.example.com:8787") === "b.example.com", "domainName(custom)");

  check(domainNamed(platform, "app.example.com:8787", "  APP.EXAMPLE.COM:8787 ") === ERGA, "domainNamed exact erga with port");
  check(domainNamed(platform, "app.example.com:8787", "app.example.com") === ERGA, "domainNamed erga without port");
  check(domainNamed(platform, "app.example.com:8787", "app.example.com:9999") === null, "domainNamed wrong port -> null");
  check(domainNamed(platform, "app.example.com:8787", " B.EXAMPLE.COM ") === "b.example.com", "domainNamed custom trimmed/lowercased");
  check(domainNamed(platform, "app.example.com:8787", "unknown.example.com") === null, "domainNamed unknown -> null");

  // sitesOf returns statuses in domainsOf order
  const sites = await sitesOf(platform);
  check(
    sites.length === 3 &&
      sites[0]!.domain === ERGA &&
      sites[0]!.status.doc === "doc-erga" &&
      sites[1]!.domain === "a.example.com" &&
      sites[2]!.domain === "b.example.com",
    "sitesOf returns every domain's status in order"
  );

  // unpublishRemoved: skips no-dot & active domains without touching site(), skips unlink when doc===null, forgets all 5
  statusCalls.length = 0;
  await unpublishRemoved(platform);
  check(statusCalls.join(",") === "empty.example.com,stale.example.com", "unpublishRemoved only checks removed custom domains with a dot");
  check(unlinkCalls.join(",") === "stale.example.com:doc-stale", "unpublishRemoved only unlinks when status.doc is non-null");
  check(forgotCalls.join("|") === "|nodot|a.example.com|empty.example.com|stale.example.com", "unpublishRemoved forgets every row");
}

function checkSnapshotBoundaries(): void {
  check(STALE_MAX_MS === 60_000 && KEEP_MS === 120_000, "snapshot timing constants");
  const page = {
    gen: "g1",
    docId: "d1",
    address: "/a/b",
    before: "<h>",
    after: "</h>",
    files: ["index.html"],
    site: { redirects: [] },
    at: 1,
    version: null,
  };
  const sOn: Served = { page, bars: true };
  const sOff: Served = { page: { ...page, gen: "g2" }, bars: false };
  check(
    isLivePage(page) && isServed(sOn) && !isLivePage({ bad: 1 }) && !isServed({ page, bars: "yes" }),
    "LivePage & Served schema checks"
  );
  check(tagOf(sOn) === "g1:1" && tagOf(sOff) === "g2:0", "tagOf bars 1 vs 0");

  const now = 500_000;
  // Exact decide() boundaries: recheckMs <= 0, age === recheckMs - 1 vs === recheckMs, age === STALE_MAX_MS - 1 vs === STALE_MAX_MS
  check(decide({ served: sOn, checked: now }, undefined, now, 0).do === "ask", "recheckMs=0 -> ask");
  check(decide({ served: sOn, checked: now }, undefined, now, -5).do === "ask", "recheckMs<0 -> ask");

  const dFresh = decide({ served: sOn, checked: now - 9_999 }, undefined, now, 10_000);
  check(dFresh.do === "serve" && !dFresh.refresh && dFresh.copy.served === sOn, "age < recheckMs -> fresh");
  const dRef = decide({ served: sOn, checked: now - 10_000 }, undefined, now, 10_000);
  check(dRef.do === "serve" && dRef.refresh, "age === recheckMs -> refresh");
  const dLast = decide({ served: sOn, checked: now - (STALE_MAX_MS - 1) }, undefined, now, 10_000);
  check(dLast.do === "serve" && dLast.refresh, "age === STALE_MAX_MS - 1 still serves");
  const dStaleToCache = decide({ served: sOn, checked: now - STALE_MAX_MS }, undefined, now, 10_000);
  check(dStaleToCache.do === "cache", "age === STALE_MAX_MS is stale and probes undefined cache");
  const dStaleCacheNull = decide({ served: sOn, checked: now - STALE_MAX_MS }, null, now, 10_000);
  check(dStaleCacheNull.do === "ask", "stale memo + null cache -> ask");
  const dCacheFallback = decide({ served: sOn, checked: now - STALE_MAX_MS }, { served: sOff, checked: now - 100 }, now, 10_000);
  check(
    dCacheFallback.do === "serve" && !dCacheFallback.refresh && dCacheFallback.copy.served === sOff,
    "stale memo falls back to fresh cache"
  );

  // settle() all branches
  check(settle(sOn, null, now) === null, "settle(null) -> null");
  const sSameOk = settle(sOn, { same: true, tag: "g1:1" }, now);
  check(sSameOk !== null && sSameOk !== "keep" && sSameOk.served === sOn && sSameOk.checked === now, "settle(same match)");
  check(settle(null, { same: true, tag: "g1:1" }, now) === "keep", "settle(same with known=null) -> keep");
  check(settle(sOn, { same: true, tag: "g1:0" }, now) === "keep", "settle(same tag mismatch) -> keep");
  const sNewOk = settle(sOn, { same: false, served: sOff }, now);
  check(sNewOk !== null && sNewOk !== "keep" && sNewOk.served.page.gen === "g2" && sNewOk.checked === now, "settle(new valid)");
  check(settle(sOn, { same: false, served: { bad: true } }, now) === "keep", "settle(new invalid) -> keep");

  // kept() exact KEEP_MS boundary and previous === null vs non-null
  const kNoPrev = kept(
    "g-new",
    null,
    [
      { gen: "g-drop", at: now - KEEP_MS },
      { gen: "g-edge", at: now - (KEEP_MS - 1) },
    ],
    now
  );
  check(
    !kNoPrev.keep.has("g-drop") && kNoPrev.keep.has("g-edge") && kNoPrev.keep.has("g-new") && kNoPrev.retired.length === 1,
    "kept() boundary & null previous"
  );
  const kWithPrev = kept("g-new", "g-prev", [], now);
  check(
    kWithPrev.keep.has("g-prev") && kWithPrev.retired.length === 1 && kWithPrev.retired[0]!.at === now,
    "kept() records previous at now"
  );
}

function checkStateBoundaries(): void {
  const live1 = { doc: "d1", version: 1, at: 100 };
  const live2 = { doc: "d2", version: null, at: 200 };

  // load: valid published with matching live keeps published + resets running=false + no alarm
  const loadMatch = step(FREE, {
    type: "load",
    stored: { state: "published", live: null, epoch: 4, running: true, doc: "d1", bars: false, linked: { at: 1, by: "ada" }, by: "ada" },
    live: live1,
  });
  check(
    loadMatch.s.state === "published" &&
      !loadMatch.s.running &&
      loadMatch.s.live === live1 &&
      loadMatch.s.epoch === 4 &&
      !loadMatch.fx.alarm,
    "load valid published with matching live"
  );

  // load: valid published with null live downgrades to linked
  const loadNullLive = step(FREE, {
    type: "load",
    stored: { state: "published", live: live1, epoch: 4, running: false, doc: "d1", bars: false, linked: null, by: "ada" },
    live: null,
  });
  check(loadNullLive.s.state === "linked" && loadNullLive.s.live === null, "load published with null live -> linked");

  // statusOf on FREE vs linked vs failed
  const stFree = statusOf(FREE);
  check(
    stFree.state === "free" &&
      stFree.doc === null &&
      !stFree.bars &&
      stFree.live === null &&
      stFree.error === null &&
      stFree.by === null &&
      stFree.linked === null,
    "statusOf(FREE)"
  );

  // link from FREE checks fx.alarm === 'delete', fx.tell === ['d1'], epoch+1, linked metadata
  const rLink = step(FREE, { type: "link", doc: "d1", bars: true, by: "ada", at: 50 });
  check(
    rLink.s.state === "linked" &&
      rLink.s.epoch === 1 &&
      rLink.s.linked?.at === 50 &&
      rLink.s.linked?.by === "ada" &&
      rLink.s.by === null &&
      rLink.fx.alarm === "delete" &&
      rLink.fx.tell?.join(",") === "d1",
    "link from FREE"
  );

  // link same doc same bars -> no-op (no fx); different bars -> tell [doc], no alarm
  const rSame = step(rLink.s, { type: "link", doc: "d1", bars: true, by: "bob", at: 60 });
  check(rSame.s === rLink.s && Object.keys(rSame.fx).length === 0, "link same doc+bars is no-op");
  const rBars = step(rLink.s, { type: "link", doc: "d1", bars: false, by: "bob", at: 60 });
  check(rBars.s.state === "linked" && !rBars.s.bars && rBars.fx.tell?.join(",") === "d1" && !rBars.fx.alarm, "link toggles bars");

  // link different doc -> refused { claimed: 'd1' }
  const rRef = step(rBars.s, { type: "link", doc: "d2", bars: true, by: "bob", at: 70 });
  check(
    rRef.s === rBars.s && "claimed" in (rRef.fx.refused ?? {}) && (rRef.fx.refused as { claimed: string }).claimed === "d1",
    "link refused claimed"
  );

  // publish on FREE -> refused { unlinked: true }; publish wrong doc -> refused { claimed: 'd1' }
  const pFree = step(FREE, { type: "publish", doc: "d1", by: "ada" });
  check((pFree.fx.refused as { unlinked?: boolean } | undefined)?.unlinked === true, "publish on FREE refused unlinked: true");
  const pWrong = step(rBars.s, { type: "publish", doc: "d2", by: "bob" });
  check((pWrong.fx.refused as { claimed?: string } | undefined)?.claimed === "d1", "publish wrong doc refused claimed");

  // publish -> publishing (alarm: set, tell: [d1]), publish again while !running (again=false, updates by, tell: [d1]), alarm -> run
  const p1 = step(rBars.s, { type: "publish", doc: "d1", by: "ada" });
  check(p1.s.state === "publishing" && !p1.s.again && p1.fx.alarm === "set" && p1.fx.tell?.join(",") === "d1", "publish sets alarm");
  const p2 = step(p1.s, { type: "publish", doc: "d1", by: "bob" });
  check(
    p2.s.state === "publishing" && p2.s.by === "bob" && !p2.s.again && !p2.fx.alarm && p2.fx.tell?.join(",") === "d1",
    "publish while !running updates by, again stays false"
  );
  const a1 = step(p2.s, { type: "alarm" });
  check(
    a1.s.state === "publishing" && a1.s.running && a1.fx.run?.epoch === 1 && a1.fx.run.doc === "d1" && a1.fx.tell?.join(",") === "d1",
    "alarm starts run"
  );
  check(step(a1.s, { type: "alarm" }).fx.run === undefined, "alarm while running is no-op");

  // replace while running: preserves running=true & live, bumps epoch, tells BOTH [d1, d2], deletes alarm
  const rep = step(a1.s, { type: "replace", doc: "d2", bars: true, by: "carol", at: 90 });
  check(
    rep.s.state === "linked" &&
      rep.s.doc === "d2" &&
      rep.s.epoch === 2 &&
      rep.s.running &&
      rep.fx.alarm === "delete" &&
      rep.fx.tell?.join(",") === "d1,d2",
    "replace while running tells both old and new docs"
  );

  // publish d2 while old epoch-1 run is still running, then epoch-1 fail arrives -> immediately starts epoch-2 run!
  const pD2 = step(rep.s, { type: "publish", doc: "d2", by: "carol" });
  const staleFailStartsNew = step(pD2.s, { type: "fail", epoch: 1, error: "old-err" });
  check(
    staleFailStartsNew.s.state === "publishing" &&
      staleFailStartsNew.s.running &&
      staleFailStartsNew.fx.tell?.join(",") === "d2" &&
      staleFailStartsNew.fx.run?.epoch === 2 &&
      staleFailStartsNew.fx.run.doc === "d2",
    "stale epoch fail while new doc is publishing starts new run immediately"
  );

  // Ready for current epoch -> published
  const doneD2 = step(staleFailStartsNew.s, { type: "ready", epoch: 2, live: live2 });
  check(
    doneD2.s.state === "published" && !doneD2.s.running && doneD2.s.live === live2 && doneD2.fx.tell?.join(",") === "d2",
    "ready publishes live2"
  );
  check(statusOf(doneD2.s).error === null && statusOf(doneD2.s).live === live2, "statusOf published has null error");

  // Duplicate fail/ready with SAME epoch while already published (not publishing) must be ignored
  const dupFailSameEpoch = step(doneD2.s, { type: "fail", epoch: 2, error: "spurious" });
  check(
    dupFailSameEpoch.s.state === "published" && Object.keys(dupFailSameEpoch.fx).length === 0,
    "same-epoch fail when published is ignored"
  );

  // Unlink wrong doc -> no-op; unlink right doc -> FREE with epoch+1, drop=true, alarm=delete, tell=[d2]
  const uWrong = step(doneD2.s, { type: "unlink", doc: "d1" });
  check(uWrong.s === doneD2.s && Object.keys(uWrong.fx).length === 0, "unlink wrong doc is no-op");
  const uRight = step(doneD2.s, { type: "unlink", doc: "d2" });
  check(
    uRight.s.state === "free" &&
      uRight.s.epoch === 3 &&
      uRight.fx.drop === true &&
      uRight.fx.alarm === "delete" &&
      uRight.fx.tell?.join(",") === "d2",
    "unlink right doc drops & bumps epoch"
  );

  // Stale ready/fail arriving when FREE with running=true clears running=false with empty fx
  const runningFree: Site = { ...FREE, epoch: 3, running: true };
  const sClear = step(runningFree, { type: "fail", epoch: 2, error: "late" });
  check(sClear.s.state === "free" && !sClear.s.running && Object.keys(sClear.fx).length === 0, "late fail on FREE clears running");

  // Forget on FREE -> no-op
  const fFree = step(FREE, { type: "forget", doc: "d1" });
  check(fFree.s === FREE && Object.keys(fFree.fx).length === 0, "forget on FREE is no-op");
}
