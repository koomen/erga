// Parity (R16): the gate answers alike for the two ways to sign people in (OIDC and Access), parses query strings
// consistently, handles privateHost + deploy-trusted redirects across agent modes, and matches GatePages on CloudFront
// to the Worker's cookie-free pages-origin rules.

import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPagesFunctions, FUNCTION_MAX, refused } from "../../../../gate/build.ts";
import { type AgentMode, type Config } from "../../../../gate/core.ts";
import { toWeb } from "../../../../server/http.ts";
import { serveClear, serveParentFetchLoader, serveParentFetchWorker } from "../../../../server/pages/index.ts";
import { PAGES_VARY } from "../../../../shared/offline.ts";
import { type Check, codeForm, makeAlbPrivateHarness, type Outcome, outcomeOf, signedIn, worldOf } from "./checks.ts";
import { JOURNEYS } from "./journeys.ts";
import { APP, CHALLENGE, hopOf, WHOLE } from "./situations.ts";
import type { Setup } from "./vocabulary.ts";
import type { World } from "./world.ts";

const PAGE = { accept: "text/html", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "none" };

/** An answer, in the words that are checked. */
async function said(w: World, request: Request): Promise<string> {
  const answer = await w.fetch(request);
  const text = await answer.text();
  const sets = answer.headers
    .getSetCookie()
    .map((l) => l.split("=")[0] + (/Max-Age=0\b/.test(l) ? "-" : "+"))
    .sort();
  const next = answer.headers.get("location") ?? hopOf(text);
  const to = next ? ` to ${new URL(next, request.url).host.split(".")[0]}${new URL(next, request.url).pathname}` : "";
  const who = answer.headers.get("x-erga-stub");
  return `${answer.status}${who ? ` (${who})` : ""}${to}${sets.length ? ` ${sets.join(",")}` : ""}`;
}

/** Members only: each journey under the gate's own sign-in and under Access, for each place the documents are. */
async function signIns(): Promise<Outcome> {
  const cases: string[] = [];
  let tried = 0;
  for (const j of JOURNEYS) {
    const r = await j.run();
    for (const site of ["same", "cross"]) {
      const [oidc, access] = [`sso-oidc-${site}`, `sso-access-${site}`].map((name) => r.failures.includes(name));
      // A journey that only one of the two has is no difference.
      if (!/provider|two-tabs|agent-token|private-off-agent|next-own/.test(j.id)) tried++;
      else continue;
      if (oidc != access)
        cases.push(
          `${j.id}, documents ${site}-site: ${oidc ? "fails" : "ends well"} with the gate's sign-in, ${access ? "fails" : "ends well"} behind Access`
        );
    }
  }
  return {
    ok: !cases.length,
    tried,
    failed: cases.length,
    failures: cases.map((c) => c.split(":")[0]),
    saw: cases.join("\n") || `the same journeys end alike (${tried})`,
  };
}

const TRUSTED_CB = "https://agent.example.com/v1/connectors/oauth/erga/callback";
const PRIV_HOST = "mcp.erga.example.com";

/** F3: query-string rules (duplicate encoded keys refused 400, same raw key first-value-wins, malformed % refused). */
async function queryParity(): Promise<Outcome> {
  const m: Setup = { open: false, idp: "oidc", site: "cross" };
  const w = await worldOf(m, { agents: "oauth", config: { health: undefined } });
  const b = await signedIn(w);
  const cookie = b.cookies(new URL(w.origin()), w.c.shell, true);
  const base = `response_type=code&redirect_uri=${encodeURIComponent(APP)}&code_challenge=${CHALLENGE}&code_challenge_method=S256&state=s1`;
  const cases: [string, string][] = [];
  const check = async (name: string, pathWithQuery: string, wantStatus: number, o: { method?: string; auth?: boolean } = {}) => {
    const method = o.method ?? "GET";
    const req = new Request(`${w.origin()}${pathWithQuery}`, {
      method,
      headers: {
        ...PAGE,
        ...(o.auth !== false ? { cookie } : {}),
        ...(method == "POST"
          ? { "content-type": "application/x-www-form-urlencoded", origin: w.origin(), "sec-fetch-site": "same-origin" }
          : {}),
      },
      ...(method == "POST" ? { body: "approve=1" } : {}),
    });
    const wa = await said(w, req);
    cases.push([name, wa.startsWith(`${wantStatus}`) ? "" : `expected ${wantStatus}, got ${wa}`]);
  };

  // Duplicate keys under two raw encodings: refused 400 regardless of key order.
  await check("authorize client_id + client%5Fid", `/oauth/authorize?${base}&client_id=Good.123456&client%5Fid=Evil.654321`, 400);
  await check("authorize client%5Fid + client_id", `/oauth/authorize?${base}&client%5Fid=Evil.654321&client_id=Good.123456`, 400);
  await check(
    "authorize POST redirect_uri + redirect%5Furi",
    `/oauth/authorize?${base}&client_id=Good.123456&redirect%5Furi=https://evil.example.org/cb`,
    400,
    { method: "POST" }
  );
  await check(
    "authorize code_challenge + code%5Fchallenge",
    `/oauth/authorize?${base}&client_id=Good.123456&code%5Fchallenge=${CHALLENGE}`,
    400
  );
  await check("sign-in next + nex%74", `/_edge/sign-in?next=/documents&nex%74=//evil.example.org/`, 400, { auth: false });
  await check("callback state + stat%65", `/_edge/callback?code=good&state=s1&stat%65=s2`, 400, { auth: false });
  await check("signed-out end + en%64", `/auth/signed-out?end=1&en%64=2`, 400, { auth: false });
  await check("agents metadata dup query", `/.well-known/oauth-authorization-server?a=1&%61=2`, 400, { auth: false });
  await check("documents plus vs %20 key", `/documents?a+b=1&a%20b=2`, 400);
  await check("documents hex case %5fid vs %5Fid", `/documents?client%5fid=1&client%5Fid=2`, 400);

  // Repeated identical raw key: first value wins identically to URLSearchParams.
  await check("authorize repeated same raw client_id", `/oauth/authorize?${base}&client_id=Good.123456&client_id=Other.999999`, 200);
  await check(
    "authorize repeated same raw redirect_uri (good first)",
    `/oauth/authorize?${base}&client_id=Good.123456&redirect_uri=https://evil.example.org/cb`,
    200
  );
  await check(
    "authorize malformed first client_id=%ZZ + valid second",
    `/oauth/authorize?${base}&client_id=%ZZ&client_id=Good.123456`,
    400
  );
  await check("prototype property keys", `/documents?toString=1&constructor=2&__proto__=3`, 200);

  return outcomeOf(cases, "query-string rules held in every case");
}

/** F8(d): deploy-trusted redirects across bridge/oauth (Worker gate) and AWS ALB + PrivateLink end-to-end code exchange. */
async function privateTrustedParity(): Promise<Outcome> {
  const m: Setup = { open: false, idp: "oidc", site: "cross" };
  const cases: [string, string][] = [];
  const trustedQ = new URLSearchParams({ ...WHOLE, redirect_uri: TRUSTED_CB }).toString();
  const evilQ = new URLSearchParams({ ...WHOLE, redirect_uri: "https://evil.example.org/cb" }).toString();

  // 1. Worker gate (`bridge` and `oauth`): deploy-trusted silent GET, framed GET, POST approve/deny, code exchange -> /mcp.
  const cfg: Partial<Config> = { health: undefined, redirects: [TRUSTED_CB], trustedRedirects: [TRUSTED_CB] };
  for (const agents of ["bridge", "oauth"] as AgentMode[]) {
    const w = await worldOf(m, { agents, config: cfg });
    const b = await signedIn(w);
    const ck = b.cookies(new URL(w.origin()), w.c.shell, true);
    const postHdr = {
      "content-type": "application/x-www-form-urlencoded",
      origin: w.origin(),
      "sec-fetch-site": "same-origin",
      cookie: ck,
    };

    const silent = await w.fetch(new Request(`${w.origin()}/oauth/authorize?${trustedQ}`, { headers: { ...PAGE, cookie: ck } }));
    const locUrl = silent.headers.get("location") ? new URL(silent.headers.get("location")!) : null;
    const code = locUrl?.searchParams.get("code") ?? "";
    const iss = locUrl?.searchParams.get("iss") ?? "";
    cases.push([
      `${agents}: silent trusted GET /oauth/authorize carries code & shell iss`,
      silent.status == 302 && code.startsWith("c.") && iss == w.origin()
        ? ""
        : `status=${silent.status} iss=${iss} code=${code.slice(0, 8)}`,
    ]);

    const framed = await w.fetch(
      new Request(`${w.origin()}/oauth/authorize?${trustedQ}`, { headers: { ...PAGE, "sec-fetch-dest": "iframe", cookie: ck } })
    );
    cases.push([`${agents}: framed trusted GET /oauth/authorize`, framed.status == 200 ? "" : `got ${framed.status}`]);

    const approve = await w.fetch(
      new Request(`${w.origin()}/oauth/authorize?${trustedQ}`, { method: "POST", headers: postHdr, body: "approve=1" })
    );
    const deny = await w.fetch(
      new Request(`${w.origin()}/oauth/authorize?${trustedQ}`, { method: "POST", headers: postHdr, body: "deny=1" })
    );
    cases.push([
      `${agents}: POST approve/deny carry shell iss`,
      approve.status == 302 &&
      deny.status == 302 &&
      new URL(approve.headers.get("location")!).searchParams.get("iss") == w.origin() &&
      new URL(deny.headers.get("location")!).searchParams.get("iss") == w.origin()
        ? ""
        : `approve=${approve.status} deny=${deny.status}`,
    ]);

    const evil = await w.fetch(new Request(`${w.origin()}/oauth/authorize?${evilQ}`, { headers: { ...PAGE, cookie: ck } }));
    cases.push([`${agents}: disallowed redirect refused 400`, evil.status == 400 ? "" : `got ${evil.status}`]);

    const tokRes = await w.fetch(
      new Request(`${w.origin()}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: codeForm(WHOLE.client_id, code, { redirect_uri: TRUSTED_CB }),
      })
    );
    const tokJson = tokRes.status == 200 ? ((await tokRes.json()) as { access_token?: string }) : null;
    const mcpRes = tokJson?.access_token
      ? await w.fetch(
          new Request(`${w.origin()}/mcp`, {
            method: "POST",
            headers: { authorization: `Bearer ${tokJson.access_token}` },
            body: "{}",
          })
        )
      : null;
    cases.push([
      `${agents}: code exchanges and opens /mcp`,
      tokRes.status == 200 && mcpRes?.status == 200 && mcpRes.headers.get("x-erga-stub") == "agent"
        ? ""
        : `token=${tokRes.status} mcp=${mcpRes?.status} stub=${mcpRes?.headers.get("x-erga-stub")}`,
    ]);
  }

  // 2. AWS ALB + PrivateLink (`fromAlb` + `fromPrivate`): silent trusted GET, framed GET, POST approve/deny, PrivateLink exchange & 404s.
  const shell = "erga.example.com";
  const origin = `https://${shell}`;
  const { albFetch, privFetch, jwt, albHeader } = await makeAlbPrivateHarness({
    shell,
    privateHost: PRIV_HOST,
    redirects: [TRUSTED_CB],
    trustedRedirects: [TRUSTED_CB],
  });
  const albPostHdr = {
    "content-type": "application/x-www-form-urlencoded",
    origin,
    "sec-fetch-site": "same-origin",
    [albHeader]: jwt,
  };
  const silent = await albFetch(new Request(`${origin}/oauth/authorize?${trustedQ}`, { headers: { ...PAGE, [albHeader]: jwt } }));
  const locUrl = silent.headers.get("location") ? new URL(silent.headers.get("location")!) : null;
  const code = locUrl?.searchParams.get("code") ?? "";
  const iss = locUrl?.searchParams.get("iss") ?? "";
  cases.push([
    "alb-private: silent trusted GET /oauth/authorize carries code & privateHost iss",
    silent.status == 302 && code.startsWith("c.") && iss == `https://${PRIV_HOST}`
      ? ""
      : `status=${silent.status} iss=${iss} code=${code.slice(0, 8)}`,
  ]);

  const framed = await albFetch(
    new Request(`${origin}/oauth/authorize?${trustedQ}`, { headers: { ...PAGE, "sec-fetch-dest": "iframe", [albHeader]: jwt } })
  );
  cases.push(["alb-private: framed trusted GET /oauth/authorize", framed.status == 200 ? "" : `got ${framed.status}`]);

  const approve = await albFetch(
    new Request(`${origin}/oauth/authorize?${trustedQ}`, { method: "POST", headers: albPostHdr, body: "approve=1" })
  );
  const deny = await albFetch(
    new Request(`${origin}/oauth/authorize?${trustedQ}`, { method: "POST", headers: albPostHdr, body: "deny=1" })
  );
  cases.push([
    "alb-private: POST approve/deny carry privateHost iss",
    approve.status == 302 &&
    deny.status == 302 &&
    new URL(approve.headers.get("location")!).searchParams.get("iss") == `https://${PRIV_HOST}` &&
    new URL(deny.headers.get("location")!).searchParams.get("iss") == `https://${PRIV_HOST}`
      ? ""
      : `approve=${approve.status} deny=${deny.status}`,
  ]);

  const evil = await albFetch(new Request(`${origin}/oauth/authorize?${evilQ}`, { headers: { ...PAGE, [albHeader]: jwt } }));
  cases.push(["alb-private: disallowed redirect refused 400", evil.status == 400 ? "" : `got ${evil.status}`]);

  const tokRes = await privFetch(
    new Request(`https://${PRIV_HOST}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: codeForm(WHOLE.client_id, code, { redirect_uri: TRUSTED_CB }),
    })
  );
  const tokJson = tokRes.status == 200 ? ((await tokRes.json()) as { access_token?: string }) : null;
  const mcpRes = tokJson?.access_token
    ? await privFetch(
        new Request(`https://${PRIV_HOST}/mcp`, {
          method: "POST",
          headers: { authorization: `Bearer ${tokJson.access_token}` },
          body: "{}",
        })
      )
    : null;
  cases.push([
    "alb-private: code exchanges on privateHost and opens /mcp",
    tokRes.status == 200 && mcpRes?.status == 200 && mcpRes.headers.get("x-erga-stub") == "agent"
      ? ""
      : `token=${tokRes.status} mcp=${mcpRes?.status} stub=${mcpRes?.headers.get("x-erga-stub")}`,
  ]);

  for (const blocked of ["/", "/documents", "/oauth/authorize", "/oauth/refresh", "/_edge/sign-in", "/auth/signed-out"]) {
    const r = await privFetch(new Request(`https://${PRIV_HOST}${blocked}`, { headers: PAGE }));
    cases.push([`alb-private: privateHost blocks ${blocked}`, r.status == 404 ? "" : `got ${r.status}`]);
  }
  return outcomeOf(cases, "privateHost & trustedRedirects held across all agent modes");
}

/** F8(d): Parity between Worker pages-origin handlers and the built AWS GatePages + GatePagesSw CloudFront Functions. */
async function pagesParity(): Promise<Outcome> {
  const shell = "erga.example.com";
  const appOrigin = `https://${shell}`;
  const deployed = await buildPagesFunctions({ shell, https: true }, false, () => {});
  const cases: [string, string][] = [];
  for (const [label, code] of [
    ["GatePages", deployed.pages],
    ["GatePagesSw", deployed.sw],
  ] as const) {
    const bytes = new TextEncoder().encode(code).length;
    cases.push([
      `${label} fits 10 KB and passes cloudfront-js-2.0 check`,
      bytes <= FUNCTION_MAX && !refused(code).length ? "" : `${bytes} B, refused=${refused(code).join(",")}`,
    ]);
  }

  const dir = mkdtempSync(join(realpathSync(tmpdir()), "pages-parity-"));
  try {
    const mod = await buildPagesFunctions({ shell, https: true }, true);
    const pagesFile = join(dir, "pages.mjs");
    const swFile = join(dir, "pages-sw.mjs");
    writeFileSync(pagesFile, mod.pages);
    writeFileSync(swFile, mod.sw);
    type CfHandler = (e: { request: { method: string; uri: string; headers: Record<string, { value: string }> } }) => {
      statusCode: number;
      headers: Record<string, { value: string }>;
      cookies?: unknown;
      body?: { data: string };
    };
    const pagesHandler = (await import(pagesFile)).handler as CfHandler;
    const swHandler = (await import(swFile)).handler as CfHandler;
    // Mirrors PagesDistribution: CacheBehaviors routes /erga-sw.js to GatePagesSw; DefaultCacheBehavior routes * to GatePages.
    const cfHandler: CfHandler = (e) => (e.request.uri == "/erga-sw.js" ? swHandler(e) : pagesHandler(e));

    // Direct cross-function isolation checks.
    const pagesOnSw = pagesHandler({
      request: { method: "GET", uri: "/erga-sw.js", headers: { "sec-fetch-mode": { value: "navigate" } } },
    });
    const swOnDoc = swHandler({
      request: { method: "GET", uri: "/ada/notes/index.html", headers: { "sec-fetch-mode": { value: "navigate" } } },
    });
    const swOnOptions = swHandler({ request: { method: "OPTIONS", uri: "/erga-sw.js", headers: {} } });
    cases.push([
      "GatePages refuses /erga-sw.js and GatePagesSw refuses other paths/methods",
      pagesOnSw.statusCode == 403 && swOnDoc.statusCode == 403 && swOnOptions.statusCode == 403
        ? ""
        : `pagesOnSw=${pagesOnSw.statusCode}, swOnDoc=${swOnDoc.statusCode}, swOnOptions=${swOnOptions.statusCode}`,
    ]);

    // Worker equivalent of server/app.ts's pages-origin routing (zero cookies, strict SW & nav checks).
    const workerPages = async (uri: string, method: string, headers: Record<string, string>): Promise<Response> => {
      if (uri == "/erga-sw.js" && (method == "GET" || method == "HEAD")) {
        const res = toWeb(await serveParentFetchWorker());
        return method == "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
      }
      if (headers["service-worker"]?.trim().toLowerCase() == "script")
        return new Response("Forbidden", { status: 403, headers: { "cache-control": "no-store", vary: "Service-Worker" } });
      if (uri == "/erga-clear" && method == "GET") return toWeb(serveClear(appOrigin, null));
      const dest = headers["sec-fetch-dest"] ?? "";
      if (method == "GET" && (uri == "/erga-loader" || headers["sec-fetch-mode"] == "navigate" || /^(iframe|frame|document)$/.test(dest)))
        return toWeb(await serveParentFetchLoader(appOrigin, null));
      return new Response("Forbidden", { status: 403, headers: { "cache-control": "no-store", vary: PAGES_VARY } });
    };

    const probes: [string, string, string, Record<string, string>][] = [
      ["GET /erga-sw.js", "/erga-sw.js", "GET", { "service-worker": "script" }],
      ["HEAD /erga-sw.js", "/erga-sw.js", "HEAD", {}],
      ["rogue SW on doc path", "/ada/notes/sw.js", "GET", { "service-worker": "script", "sec-fetch-mode": "navigate" }],
      ["rogue SW on /erga-clear", "/erga-clear", "GET", { "service-worker": " Script " }],
      ["GET /erga-clear in iframe", "/erga-clear", "GET", { "sec-fetch-dest": "iframe" }],
      ["GET /erga-loader", "/erga-loader", "GET", {}],
      ["GET doc iframe nav", "/ada/notes/index.html", "GET", { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }],
      ["GET doc document nav", "/ada/notes/index.html", "GET", { "sec-fetch-dest": "document" }],
      ["GET direct subresource style", "/ada/notes/style.css", "GET", { "sec-fetch-dest": "style", "sec-fetch-mode": "no-cors" }],
      ["GET direct subresource fetch", "/ada/notes/secret.json", "GET", { "sec-fetch-dest": "empty" }],
      ["POST doc path", "/ada/notes/index.html", "POST", { "sec-fetch-mode": "navigate" }],
    ];

    for (const [name, uri, method, hdrs] of probes) {
      const cf = cfHandler({
        request: {
          method,
          uri,
          headers: Object.fromEntries(Object.entries(hdrs).map(([k, v]) => [k, { value: v }])),
        },
      });
      const wk = await workerPages(uri, method, hdrs);
      const wkBody = method == "HEAD" ? "" : await wk.text();
      const cfBody = cf.body?.data ?? "";
      const errs: string[] = [];
      if (wk.status != cf.statusCode) errs.push(`status worker=${wk.status} cf=${cf.statusCode}`);
      if (wk.headers.getSetCookie().length || cf.cookies) errs.push("unexpected cookie");
      if (wk.status == 200 && uri == "/erga-sw.js") {
        if (wk.headers.get("service-worker-allowed") != "/" || cf.headers["service-worker-allowed"]?.value != "/")
          errs.push("missing Service-Worker-Allowed: /");
        if (method == "HEAD" && (wkBody || cfBody)) errs.push("HEAD returned body");
      }
      if (wk.status == 200 && uri == "/erga-clear") {
        const wCsp = wk.headers.get("content-security-policy") ?? "";
        const cCsp = cf.headers["content-security-policy"]?.value ?? "";
        if (!wCsp.includes(`frame-ancestors ${appOrigin}`) || !cCsp.includes(`frame-ancestors ${appOrigin}`))
          errs.push(`CSP frame-ancestors mismatch worker="${wCsp}" cf="${cCsp}"`);
        if (wk.headers.get("referrer-policy") != "no-referrer" || cf.headers["referrer-policy"]?.value != "no-referrer")
          errs.push("missing referrer-policy: no-referrer");
        if (wkBody.includes(',"*"') || cfBody.includes(',"*"') || !wkBody.includes(appOrigin) || !cfBody.includes(appOrigin))
          errs.push("clear postMessage origin must name appOrigin, never *");
      }
      if (wk.status == 200 && uri != "/erga-sw.js" && uri != "/erga-clear") {
        for (const [label, body, csp] of [
          ["worker", wkBody, wk.headers.get("content-security-policy") ?? ""],
          ["cf", cfBody, cf.headers["content-security-policy"]?.value ?? ""],
        ] as const) {
          const script = /<script>([\s\S]+)<\/script>$/.exec(body)?.[1] ?? "";
          const hash = createHash("sha256").update(script).digest("base64");
          if (!csp.includes(`script-src 'sha256-${hash}'`) || !csp.includes(`frame-ancestors ${appOrigin}`))
            errs.push(`${label} loader CSP invalid`);
        }
      }
      cases.push([name, errs.join("; ")]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return outcomeOf(cases, "GatePages matched Worker pages-origin rules");
}

export const PARITY: Check[] = [
  { id: "sign-ins", kind: "parity", title: "The gate's own sign-in and Access end the same journeys alike", why: "R16, R12", run: signIns },
  {
    id: "query",
    kind: "parity",
    title: "The Worker parses query strings consistently and refuses duplicate encoded keys",
    why: "R16, R11",
    run: queryParity,
  },
  {
    id: "private-trusted",
    kind: "parity",
    title: "privateHost and deploy-trusted redirects hold across all agent modes",
    why: "R16, R11",
    run: privateTrustedParity,
  },
  {
    id: "pages",
    kind: "parity",
    title: "GatePages on CloudFront matches the Worker's cookie-free pages-origin rules",
    why: "R16, R9, R10",
    run: pagesParity,
  },
];
