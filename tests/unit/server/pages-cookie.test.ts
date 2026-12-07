// Pages origin cookie-backed frame auth (server/documents/pages-origin.ts), raw file & PDF serving on the app host
// (server/documents/view.ts), viewer favicons & og:image (server/pages/viewer.ts), Cache-Control: private enforcement
// (so AWS CloudFront never caches across callers), and Worker vs CloudFront gate parity for __Host-erga-pass + ?erga-pass=.

import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, mock, test } from "bun:test";
import { buildFunction } from "../../../gate/build.ts";
import { GATE_COOKIES, type Config } from "../../../gate/core.ts";
import { handle as webGate } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import {
  bootPagesFrame,
  checkPagesCookie,
  clearPassCookies,
  pagesCookieToken,
  pagesRoutes,
  pagesToken,
  passSetCookie,
  readPagesBoot,
  readPagesCookie,
} from "../../../server/documents/pages-origin.ts";
import { PAGE_HEADER, PASS_HEADER } from "../../../shared/offline.ts";
import { respond } from "../../../server/http.ts";
import { useAssets } from "../../../server/pages/index.ts";
import { person, server, signedOut } from "../../helpers/app";
import { memberCookie } from "../../helpers/gate.ts";

afterAll(() => useAssets(null));

/** In-memory pages origin platform returning controllable responses for every document path. */
function pagesPlatform(opts: {
  files?: Record<string, { body: string; type?: string; status?: number; headers?: Record<string, string> }>;
  pagesDomain?: string;
  pagesShared?: string | null;
  app?: string;
}) {
  const asked: Request[] = [];
  const files = opts.files ?? {
    "/doc/index.html": { body: "<!doctype html><h1>Home</h1>", type: "text/html; charset=utf-8" },
    "/doc/style.css": { body: "body{color:red}", type: "text/css" },
    "/doc/data.json": { body: '{"secret":true}', type: "application/json" },
  };
  const platform = {
    secret: "s",
    pagesDomain: () => opts.pagesDomain ?? "erga-pages.example",
    pagesShared: () => opts.pagesShared ?? null,
    deploy: { app: opts.app ?? "erga.example" },
    signIn: { mode: "oauth" },
    directory: { route: async () => ({ id: "abcd1234", owner: "ada", test: false }) },
    docs: {
      fetch: async (_: unknown, r: Request) => {
        asked.push(r);
        const path = new URL(r.url).pathname;
        const hit = files[path];
        if (!hit) return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
        const headers: Record<string, string> = {
          "Content-Type": hit.type ?? "text/plain",
          "Cache-Control": "no-cache",
          ETag: '"e1"',
          ...hit.headers,
        };
        if (r.headers.get("if-none-match") == '"e1"') return new Response(null, { status: 304, headers });
        return new Response(hit.body, { status: hit.status ?? 200, headers });
      },
    },
  } as never;
  return { platform, asked };
}

test("bootstrap ?erga-pass= exchanges on Sec-Fetch-Dest: iframe for a 1-hour sliding cookie; rejected for tabs, fetches, expired passes, and wrong token kind", async () => {
  const { platform, asked } = pagesPlatform({});
  const now = Date.UTC(2026, 11, 1, 12, 0, 0);
  const boot = await pagesToken("s", "ada", "abcd1234", "https://erga.example", "/ada/notes", Date.now(), { ttl: 60 });
  const expired = await pagesToken("s", "ada", "abcd1234", "https://erga.example", "/ada/notes", now, { ttl: 60 });
  expect(await readPagesBoot("s", expired, "ada", "abcd1234", now + 61_000)).toBeNull();

  const call = (url: string, headers: Record<string, string> = {}) =>
    respond(pagesRoutes({ owner: "ada", id: "abcd1234" }), new Request(url, { headers }), platform);

  // Bootstrap rejected without Sec-Fetch-Dest: iframe|frame (document, empty, script, missing).
  for (const dest of ["document", "empty", "script", ""]) {
    const r = await call(
      `https://abcd1234-ada.erga-pages.example/ada/notes/index.html?erga-pass=${encodeURIComponent(boot)}`,
      dest ? { "Sec-Fetch-Dest": dest } : {}
    );
    expect([dest, r.status, r.headers.get("cache-control")], dest).toEqual([dest, 403, "private, no-store"]);
  }

  // First iframe load with ?erga-pass= returns 200 OK + Set-Cookie (__Host-erga-pass, HttpOnly, Secure, SameSite=None; Partitioned)
  // and strips erga-pass before forwarding to the document host.
  const first = await call(`https://abcd1234-ada.erga-pages.example/ada/notes/index.html?erga-pass=${encodeURIComponent(boot)}`, {
    "Sec-Fetch-Dest": "iframe",
  });
  expect(first.status).toBe(200);
  expect(first.headers.get("cache-control")).toBe("private, no-store");
  expect(first.headers.get("content-security-policy")).toBe("frame-ancestors https://erga.example");
  const setCookie = first.headers.getSetCookie()[0] ?? "";
  expect(setCookie).toMatch(/^__Host-erga-pass=[^;]+; Path=\/; Max-Age=3600; HttpOnly; Secure; SameSite=None; Partitioned$/);
  // erga-pass was stripped from the forwarded DO request.
  expect(new URL(asked[0].url).searchParams.has("erga-pass")).toBe(false);
  const firstHtml = await first.text();
  expect(firstHtml).toContain('"prefix":"/ada/notes/"');
  expect(firstHtml).toContain('"address":"https://erga.example/ada/notes"');

  const cookiePair = setCookie.split(";")[0];
  const cookieVal = cookiePair.slice("__Host-erga-pass=".length);
  // Cookie token cannot be replayed in ?erga-pass=; bootstrap token cannot be replayed in Cookie:.
  expect(
    (
      await call(`https://abcd1234-ada.erga-pages.example/ada/notes/index.html?erga-pass=${encodeURIComponent(cookieVal)}`, {
        "Sec-Fetch-Dest": "iframe",
      })
    ).status
  ).toBe(403);
  expect(
    (
      await call("https://abcd1234-ada.erga-pages.example/ada/notes/style.css", {
        Cookie: `__Host-erga-pass=${boot}`,
        "Sec-Fetch-Site": "same-origin",
      })
    ).status
  ).toBe(403);

  // Follow-up subresource needs Cookie + Sec-Fetch-Site: same-origin, gets Cache-Control: private, no-cache (no Set-Cookie).
  const css = await call("https://abcd1234-ada.erga-pages.example/ada/notes/style.css", {
    Cookie: cookiePair,
    "Sec-Fetch-Site": "same-origin",
  });
  expect([css.status, css.headers.get("cache-control"), css.headers.getSetCookie(), await css.text()]).toEqual([
    200,
    "private, no-cache",
    [],
    "body{color:red}",
  ]);
  // Missing or cross-site Sec-Fetch-Site on a subresource is rejected (403, private, no-store).
  for (const site of ["", "cross-site", "none", "same-site"]) {
    const bad = await call("https://abcd1234-ada.erga-pages.example/ada/notes/data.json", {
      Cookie: cookiePair,
      ...(site ? { "Sec-Fetch-Site": site } : {}),
    });
    expect([site, bad.status, bad.headers.get("cache-control")], site).toEqual([site, 403, "private, no-store"]);
  }

  // Subsequent in-frame HTML load renews the cookie (sliding 1-hour lifetime) and supports ETag -> 304.
  const second = await call("https://abcd1234-ada.erga-pages.example/ada/notes/index.html", {
    Cookie: cookiePair,
    "Sec-Fetch-Dest": "iframe",
  });
  expect(second.status).toBe(200);
  expect(second.headers.get("cache-control")).toBe("private, no-cache");
  expect(second.headers.getSetCookie()[0]).toStartWith("__Host-erga-pass=");
  const etag = second.headers.get("etag")!;
  const notModified = await call("https://abcd1234-ada.erga-pages.example/ada/notes/index.html", {
    Cookie: cookiePair,
    "Sec-Fetch-Dest": "iframe",
    "If-None-Match": etag,
  });
  expect([notModified.status, notModified.headers.get("cache-control")]).toEqual([304, "private, no-cache"]);
  expect(notModified.headers.getSetCookie()[0]).toStartWith("__Host-erga-pass=");
});

test("cookie attributes adapt to cross-site HTTPS, same-site HTTPS, local HTTP, and shared pages hosts, and /erga-clear expires them", async () => {
  expect(passSetCookie(new URL("https://abcd1234-ada.erga-pages.example/"), "https://erga.example", "abcd1234", false, "v")).toBe(
    "__Host-erga-pass=v; Path=/; Max-Age=3600; HttpOnly; Secure; SameSite=None; Partitioned"
  );
  expect(passSetCookie(new URL("https://abcd1234-ada.pages.erga.example/"), "https://erga.example", "abcd1234", false, "v")).toBe(
    "__Host-erga-pass=v; Path=/; Max-Age=3600; HttpOnly; Secure; SameSite=Lax"
  );
  expect(passSetCookie(new URL("http://abcd1234-ada.localhost:4712/"), "http://localhost:4712", "abcd1234", false, "v")).toBe(
    "__Host-erga-pass=v; Path=/; Max-Age=3600; HttpOnly; Secure; SameSite=None; Partitioned"
  );
  expect(passSetCookie(new URL("http://abcd1234-ada.internal:4712/"), "http://internal:4712", "abcd1234", false, "v")).toBe(
    "erga-pass=v; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax"
  );
  expect(passSetCookie(new URL("https://erga-pages.ada.workers.dev/"), "https://erga.ada.workers.dev", "abcd1234", true, "v")).toBe(
    "__Host-erga-p-abcd1234=v; Path=/; Max-Age=3600; HttpOnly; Secure; SameSite=None; Partitioned"
  );

  // clearPassCookies expires __Host-erga-pass on per-doc origins and every __Host-erga-p-<id> cookie on shared hosts.
  const cross = { pagesDomain: () => "erga-pages.example", pagesShared: () => null, deploy: { app: "erga.example" } } as never;
  expect(
    clearPassCookies(
      new Request("https://abcd1234-ada.erga-pages.example/erga-clear"),
      new URL("https://abcd1234-ada.erga-pages.example/erga-clear"),
      cross
    )
  ).toEqual(["__Host-erga-pass=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None; Partitioned"]);

  const shared = { pagesDomain: () => "erga-pages.example", pagesShared: () => "pages.example", deploy: { app: "erga.example" } } as never;
  expect(
    clearPassCookies(
      new Request("https://pages.example/erga-clear", {
        headers: { Cookie: "__Host-erga-p-abcd1234=a; __Host-erga-p-efgh5678=b; other=c" },
      }),
      new URL("https://pages.example/erga-clear"),
      shared
    )
  ).toEqual([
    "__Host-erga-p-abcd1234=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None; Partitioned",
    "__Host-erga-p-efgh5678=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None; Partitioned",
  ]);
});

test("every pages-origin response carries Cache-Control: private (CloudFront safety) and missing pages render a styled 404 in-frame", async () => {
  const { platform } = pagesPlatform({
    files: {
      "/doc/index.html": { body: "<!doctype html><p>ok</p>", type: "text/html; charset=utf-8" },
      "/doc/style.css": { body: "body{}", type: "text/css" },
      "/doc/about": { body: "", status: 302, headers: { Location: "about.html" } },
    },
  });
  const cookie = await pagesCookieToken("s", "ada", "abcd1234", "https://erga.example", "/ada/notes");
  const boot = await pagesToken("s", "ada", "abcd1234", "https://erga.example", "/ada/notes");
  const ask = (path: string, headers: Record<string, string>) =>
    respond(
      pagesRoutes({ owner: "ada", id: "abcd1234" }),
      new Request(`https://abcd1234-ada.erga-pages.example${path}`, { headers }),
      platform
    );

  const responses = [
    await ask(`/ada/notes/index.html?erga-pass=${encodeURIComponent(boot)}`, { "Sec-Fetch-Dest": "iframe" }),
    await ask("/ada/notes/index.html", { "Sec-Fetch-Dest": "iframe", Cookie: `__Host-erga-pass=${cookie}` }),
    await ask("/ada/notes/style.css", { "Sec-Fetch-Site": "same-origin", Cookie: `__Host-erga-pass=${cookie}` }),
    await ask("/ada/notes/about", { "Sec-Fetch-Dest": "iframe", Cookie: `__Host-erga-pass=${cookie}` }),
    await ask("/ada/notes/missing.html", { "Sec-Fetch-Dest": "iframe", Cookie: `__Host-erga-pass=${cookie}` }),
    await ask("/ada/notes/missing.png", { "Sec-Fetch-Site": "same-origin", Cookie: `__Host-erga-pass=${cookie}` }),
    await ask("/ada/notes/index.html", { "Sec-Fetch-Dest": "iframe" }),
    await ask("/other/path", { "Sec-Fetch-Dest": "iframe" }),
  ];
  for (const r of responses) {
    const cc = r.headers.get("cache-control") ?? "";
    expect(cc, `status ${r.status}`).toMatch(/^private, no-(cache|store)$/);
  }
  // Missing page inside an authorized frame renders styled 404 HTML with a link back to index.html.
  const missing = responses[4];
  expect([missing.status, missing.headers.get("content-type"), missing.headers.get("content-security-policy")]).toEqual([
    404,
    "text/html; charset=utf-8",
    "frame-ancestors https://erga.example",
  ]);
  const missingHtml = await missing.text();
  expect(missingHtml).toContain("This document has no page here.");
  expect(missingHtml).toContain('href="/ada/notes/index.html"');
});

test("raw files, inline PDFs (without sandbox), favicons via /d/<id>/doc/, and pass-free public og:image on the app host", async () => {
  const s = server();
  const p = await person(s);
  const id = await p.make();
  const putText = (path: string, body: string) => p.get(`/d/${id}/api/stored/${path}`, { method: "PUT", body });
  const putBin = (path: string, body: string, type: string) =>
    p.get(`/d/${id}/api/files/${path}`, {
      method: "PUT",
      headers: { "Content-Type": type, "Content-Length": String(body.length) },
      body,
    });
  expect(
    (
      await putText(
        "index.html",
        '<!doctype html><html><head><link rel="icon" href="fav.png"><meta property="og:image" content="cover.png"></head><body><h1>Hi</h1></body></html>'
      )
    ).status
  ).toBe(200);
  expect((await putBin("fav.png", "PNG", "image/png")).status).toBe(200);
  expect((await putBin("cover.png", "COVER", "image/png")).status).toBe(200);
  expect((await putText("secret.svg", "<svg><script>alert(1)</script></svg>")).status).toBe(200);
  expect((await putBin("paper.pdf", "%PDF-1.4\n", "application/pdf")).status).toBe(200);
  const address = (await p.tool<{ address: string }>("ls", { document: id })).result!.address;

  // Viewer head: favicon uses same-origin /d/<id>/doc/, og:image uses pass-free public path (never pages origin).
  const viewerHtml = await (await p.get(address)).text();
  expect(viewerHtml).toContain(`<link rel="icon" href="/d/${id}/doc/fav.png">`);
  expect(viewerHtml).toContain(`<meta property="og:image" content="${p.origin}${address}/cover.png">`);
  expect(viewerHtml).not.toContain("/t/");

  // Raw non-HTML files served directly on the app host: SVG sandboxed, PDF inline with default-src 'none' (no sandbox).
  const svg = await p.get(`${address}/secret.svg`);
  expect([
    svg.status,
    svg.headers.get("content-security-policy"),
    svg.headers.get("x-content-type-options"),
    svg.headers.get("cache-control"),
  ]).toEqual([200, "sandbox, frame-ancestors 'self'", "nosniff", "private, no-cache"]);
  const pdf = await p.get(`${address}/paper.pdf`);
  expect([
    pdf.status,
    pdf.headers.get("content-type"),
    pdf.headers.get("content-disposition"),
    pdf.headers.get("content-security-policy"),
    pdf.headers.get("x-content-type-options"),
    pdf.headers.get("cache-control"),
  ]).toEqual([200, "application/pdf", "inline", "default-src 'none'; frame-ancestors 'self'", "nosniff", "private, no-cache"]);

  // Signed-out caller on a private doc cannot read raw files or PDFs (redirected to sign-in).
  const anon = await s.fetch(`${p.origin}${address}/paper.pdf`, { headers: { Cookie: "erga_signed_out=1" } });
  expect(anon.status).toBe(302);
  expect(anon.headers.get("location")).toStartWith("/auth/sign-in");

  // Once shared publicly, og:image and PDF open without sign-in on pass-free public paths, and viewer favicon uses public path.
  await s.dir.config.set({ login: "tester", admin: true }, "public_sharing", true);
  expect((await p.tool("share_document", { document: id, login: "*", role: "viewer" })).ok).toBe(true);
  const pubImg = await s.fetch(`${p.origin}${address}/cover.png`, { headers: { Cookie: "erga_signed_out=1" } });
  expect([pubImg.status, await pubImg.text()]).toEqual([200, "COVER"]);
  const pubPdf = await s.fetch(`${p.origin}${address}/paper.pdf`, { headers: { Cookie: "erga_signed_out=1" } });
  expect([pubPdf.status, pubPdf.headers.get("content-disposition"), pubPdf.headers.get("content-security-policy")]).toEqual([
    200,
    "inline",
    "default-src 'none'; frame-ancestors 'self'",
  ]);
  const pubViewer = await (await s.fetch(`${p.origin}${address}`, { headers: { Cookie: "erga_signed_out=1" } })).text();
  expect(pubViewer).toContain(`<link rel="icon" href="${address}/fav.png">`);
  expect(pubViewer).toContain(`<meta property="og:image" content="${p.origin}${address}/cover.png">`);

  // /erga-clear on the pages origin expires __Host-erga-pass and sets private, no-store.
  const pagesOrigin = new URL(/<meta name="erga-pages" content="([^"]+)"/.exec(viewerHtml)![1]).origin;
  const clear = await s.fetch(`${pagesOrigin}/erga-clear`);
  expect([clear.status, clear.headers.get("cache-control")]).toEqual([200, "private, no-store"]);
  expect(clear.headers.getSetCookie()[0]).toMatch(/^__Host-erga-pass=; Path=\/; Max-Age=0; HttpOnly; Secure; SameSite=None; Partitioned$/);
});

test("Worker and CloudFront gates have identical parity: both forward __Host-erga-pass, ?erga-pass=, and Sec-Fetch-* while stripping gate cookies", async () => {
  const KEY = "parity-gate-key-1234567890";
  const cfg: Config = {
    key: KEY,
    shell: "erga.example.com",
    content: "pages.example.net",
    https: true,
    open: false,
    idp: { sso: { authorize: "https://idp.example.com/authorize", client: "c1", scope: "openid email profile" } },
    oauth: true,
    redirects: [],
  };
  expect(GATE_COOKIES(cfg)).not.toContain("__Host-erga-pass");

  const member = await memberCookie(cfg, Math.floor(Date.now() / 1000) + 3600);
  const boot = await pagesToken("s", "ada", "abcd1234", "https://erga.example.com", "/ada/notes");
  const passCookie = await pagesCookieToken("s", "ada", "abcd1234", "https://erga.example.com", "/ada/notes");

  // 1. Worker mount (gate/mounts/web.ts)
  let webGot: Request | null = null;
  const targetUrl = `https://abcd1234-ada.pages.example.net/ada/notes/index.html?erga-pass=${encodeURIComponent(boot)}`;
  const webRes = await webGate(
    new Request(targetUrl, {
      headers: {
        cookie: `member=${member}; __Host-erga-pass=${passCookie}`,
        "sec-fetch-dest": "iframe",
        "sec-fetch-site": "cross-site",
      },
    }),
    {
      config: () => cfg,
      port: webPort,
      exchange: async () => {
        throw new Error("unexpected exchange");
      },
      upstream: async (req) => {
        webGot = req;
        return new Response("ok");
      },
    }
  );
  expect(webRes.status).toBe(200);
  expect(webGot).not.toBeNull();
  const webCookies = webGot!.headers.get("cookie") ?? "";
  expect(webCookies).toContain(`__Host-erga-pass=${passCookie}`);
  expect(webCookies).not.toContain("member=");
  expect(new URL(webGot!.url).searchParams.get("erga-pass")).toBe(boot);
  expect(webGot!.headers.get("sec-fetch-dest")).toBe("iframe");
  expect(webGot!.headers.get("sec-fetch-site")).toBe("cross-site");

  // 2. CloudFront request function (gate/mounts/aws/cloudfront-request.ts built via buildFunction)
  mock.module("cloudfront", () => ({
    default: { kvs: () => ({ get: async (k: string) => (k == "key" ? KEY : null), exists: async () => false }) },
  }));
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "erga-cf-parity-"));
  const file = join(dir, "request.mjs");
  const { key: _k, ...settings } = cfg;
  writeFileSync(file, await buildFunction("request", settings, true));
  const cfHandler = (await import(file)).handler as (e: unknown) => Promise<Record<string, any>>;
  const cfOut = await cfHandler({
    context: { requestId: "r1" },
    request: {
      method: "GET",
      uri: "/ada/notes/index.html",
      querystring: { "erga-pass": { value: boot } },
      headers: {
        host: { value: "abcd1234-ada.pages.example.net" },
        "sec-fetch-dest": { value: "iframe" },
        "sec-fetch-site": { value: "cross-site" },
      },
      cookies: {
        member: { value: member },
        "__Host-erga-pass": { value: passCookie },
      },
    },
  });
  expect(cfOut.statusCode).toBeUndefined();
  expect(cfOut.cookies["__Host-erga-pass"]?.value).toBe(passCookie);
  expect(cfOut.cookies.member).toBeUndefined();
  expect(cfOut.querystring["erga-pass"]?.value).toBe(boot);
  expect(cfOut.headers["sec-fetch-dest"]?.value).toBe("iframe");
  expect(cfOut.headers["sec-fetch-site"]?.value).toBe("cross-site");

  // Validate readPagesCookie also confirms the forwarded token opens cleanly.
  expect((await readPagesCookie("s", cfOut.cookies["__Host-erga-pass"].value, "ada", "abcd1234"))?.address).toBe("/ada/notes");
});

test("a pass names the person it was made for: the directory is asked about them at each request, the cookie that follows names them too, and a pass for nobody asks nothing", async () => {
  const { platform, asked } = pagesPlatform({});
  const asks: string[] = [];
  let ok = true;
  (platform as { directory: object }).directory = {
    route: async () => ({ id: "abcd1234", owner: "ada" }),
    users: {
      allowed: async (login: string) => {
        asks.push(login);
        return ok;
      },
    },
  };
  const at = "https://abcd1234-ada.erga-pages.example/ada/notes/";
  const call = (path: string, headers: Record<string, string>) =>
    respond(pagesRoutes({ owner: "ada", id: "abcd1234" }), new Request(`${at}${path}`, { headers }), platform);
  const boot = (login?: string) => pagesToken("s", "ada", "abcd1234", "https://erga.example", "/ada/notes", Date.now(), { login });
  expect((await readPagesBoot("s", await boot("bea"), "ada", "abcd1234"))?.login).toBe("bea");
  expect((await readPagesBoot("s", await boot(), "ada", "abcd1234"))?.login).toBeUndefined();
  // The pass says who to this server only (a document's scripts can read their frame's address): the claims are
  // readable, and the person in them is sealed. Made again in its 15 seconds, the pass is the same text.
  const claims = (pass: string) => Buffer.from(pass.split(".")[0], "base64url").toString();
  expect([claims(await boot("bea")).includes('"d":"ada/abcd1234"'), claims(await boot("bea")).includes("bea")]).toEqual([true, false]);
  const at0 = Date.UTC(2026, 11, 1, 12, 0, 0);
  const made = (login: string, now: number) => pagesToken("s", "ada", "abcd1234", "https://erga.example", "/ada/notes", now, { login });
  expect(await made("bea", at0 + 14_000)).toBe(await made("bea", at0));
  expect(await made("bea", at0 + 15_000)).not.toBe(await made("bea", at0));
  expect(await made("cy", at0)).not.toBe(await made("bea", at0));

  const first = await call(`index.html?erga-pass=${encodeURIComponent(await boot("bea"))}`, { "Sec-Fetch-Dest": "iframe" });
  const cookie = first.headers.getSetCookie()[0].split(";")[0];
  expect([first.status, asks]).toEqual([200, ["bea"]]);
  expect((await readPagesCookie("s", cookie.slice(cookie.indexOf("=") + 1), "ada", "abcd1234"))?.login).toBe("bea");
  const file = () => call("style.css", { Cookie: cookie, "Sec-Fetch-Site": "same-origin" });
  expect([(await file()).status, asks]).toEqual([200, ["bea", "bea"]]);

  // An admin removed Bea: a file and the frame's page are refused (the page tells its viewer), and no cookie is set.
  ok = false;
  const css = await file();
  expect([css.status, await css.text(), css.headers.get("cache-control")]).toEqual([
    403,
    "This link has expired: reload the page.",
    "private, no-store",
  ]);
  const page = await call("index.html", { Cookie: cookie, "Sec-Fetch-Dest": "iframe" });
  expect([page.status, (await page.text()).includes('postMessage({ type: "erga-refused"'), page.headers.getSetCookie()]).toEqual([
    403,
    true,
    [],
  ]);

  // Nobody's pass (the page of someone who is not signed in): nothing to ask.
  asks.length = 0;
  const anyone = await call(`index.html?erga-pass=${encodeURIComponent(await boot())}`, { "Sec-Fetch-Dest": "iframe" });
  expect([anyone.status, asks, asked.length > 0]).toEqual([200, [], true]);
});

test("/erga-cookie-check, /erga-boot, and same-origin X-Erga-Pass header auth work on per-doc and shared pages hosts with strict boundaries", async () => {
  const { platform: base, asked } = pagesPlatform({});
  let allowed = true;
  const makePlat = (shared: string | null) =>
    ({
      ...(base as unknown as Record<string, unknown>),
      pagesShared: () => shared,
      directory: {
        route: async () => ({ id: "abcd1234", owner: "ada", test: false }),
        users: { allowed: async () => allowed },
      },
    }) as any;

  const perDocPlat = makePlat(null);
  const sharedPlat = makePlat("pages.erga.example");
  const boot = await pagesToken("s", "ada", "abcd1234", "https://erga.example", "/ada/notes", Date.now(), { login: "bea" });
  const cookieVal = await pagesCookieToken("s", "ada", "abcd1234", "https://erga.example", "/ada/notes", Date.now(), { login: "bea" });

  // /erga-cookie-check requires Sec-Fetch-Site: same-origin, returns 204 with valid cookie and 401 when dropped or wrong prefix.
  const checkUrl = new URL("https://abcd1234-ada.erga-pages.example/erga-cookie-check?at=%2Fada%2Fnotes%2F");
  expect((await checkPagesCookie(new Request(checkUrl), checkUrl, perDocPlat)).status).toBe(403);
  expect(
    (await checkPagesCookie(new Request(checkUrl, { headers: { "Sec-Fetch-Site": "same-origin" } }), checkUrl, perDocPlat)).status
  ).toBe(401);
  expect(
    (
      await checkPagesCookie(
        new Request(checkUrl, { headers: { "Sec-Fetch-Site": "same-origin", Cookie: `__Host-erga-pass=${cookieVal}` } }),
        checkUrl,
        perDocPlat
      )
    ).status
  ).toBe(204);
  const wrongAt = new URL("https://abcd1234-ada.erga-pages.example/erga-cookie-check?at=%2Fada%2Fother%2F");
  expect(
    (
      await checkPagesCookie(
        new Request(wrongAt, { headers: { "Sec-Fetch-Site": "same-origin", Cookie: `__Host-erga-pass=${cookieVal}` } }),
        wrongAt,
        perDocPlat
      )
    ).status
  ).toBe(401);
  const sharedCheck = new URL("https://pages.erga.example/erga-cookie-check?at=%2Fada%2Fnotes%2F");
  expect(
    (
      await checkPagesCookie(
        new Request(sharedCheck, { headers: { "Sec-Fetch-Site": "same-origin", Cookie: `__Host-erga-p-abcd1234=${cookieVal}` } }),
        sharedCheck,
        sharedPlat
      )
    ).status
  ).toBe(204);

  // /erga-boot requires Sec-Fetch-Dest: iframe, exchanges 60s boot pass for Erga-only SW bootstrap page + Set-Cookie.
  const bootUrl = new URL(
    `https://abcd1234-ada.erga-pages.example/erga-boot?erga-pass=${encodeURIComponent(boot)}&to=${encodeURIComponent("/ada/notes/other.html?erga-edit")}`
  );
  expect((await bootPagesFrame(new Request(bootUrl, { headers: { "Sec-Fetch-Dest": "document" } }), bootUrl, perDocPlat)).status).toBe(403);
  const bootRes = await bootPagesFrame(new Request(bootUrl, { headers: { "Sec-Fetch-Dest": "iframe" } }), bootUrl, perDocPlat);
  expect(bootRes.status).toBe(200);
  expect(bootRes.headers.get("cache-control")).toBe("private, no-store");
  expect(bootRes.headers.get("content-security-policy")).toContain("frame-ancestors https://erga.example");
  expect(bootRes.headers.get("content-security-policy")).toMatch(/script-src 'nonce-[^']+'/);
  expect(bootRes.headers.get("content-security-policy")).toContain("worker-src 'self'");
  expect(bootRes.headers.getSetCookie()[0]).toContain("__Host-erga-pass=");
  const bootHtml = await bootRes.text();
  expect(bootHtml).toContain('"/ada/notes/other.html?erga-edit="');
  expect(bootHtml).toContain('"sw":true');

  // Open-redirect and cross-prefix `to` parameters are sanitized back to `<prefix>index.html`.
  for (const evil of ["//evil.example/pwn", "https://evil.example/x", "/bob/other/index.html"]) {
    const u = new URL(`https://pages.erga.example/erga-boot?erga-pass=${encodeURIComponent(boot)}&to=${encodeURIComponent(evil)}`);
    const r = await bootPagesFrame(new Request(u, { headers: { "Sec-Fetch-Dest": "iframe" } }), u, sharedPlat);
    expect(r.status).toBe(200);
    expect(r.headers.getSetCookie()[0]).toContain("__Host-erga-p-abcd1234=");
    const html = await r.text();
    expect(html).toContain('"/ada/notes/index.html"');
    expect(html).not.toContain("evil.example");
  }

  // Silent cookie-only refresh omits the token and disables SW registration while still setting Set-Cookie.
  const silentUrl = new URL(`https://abcd1234-ada.erga-pages.example/erga-boot?erga-pass=${encodeURIComponent(boot)}&silent=1&cookie=1`);
  const silentRes = await bootPagesFrame(new Request(silentUrl, { headers: { "Sec-Fetch-Dest": "iframe" } }), silentUrl, perDocPlat);
  expect(silentRes.status).toBe(200);
  expect(silentRes.headers.getSetCookie()[0]).toContain("__Host-erga-pass=");
  const silentHtml = await silentRes.text();
  expect(silentHtml).toContain('"silent":true');
  expect(silentHtml).toContain('"sw":false');
  expect(silentHtml).toContain('"token":""');

  // Cookie token cannot be replayed at /erga-boot, and removed users are refused.
  const wrongTok = new URL(`https://abcd1234-ada.erga-pages.example/erga-boot?erga-pass=${encodeURIComponent(cookieVal)}`);
  expect((await bootPagesFrame(new Request(wrongTok, { headers: { "Sec-Fetch-Dest": "iframe" } }), wrongTok, perDocPlat)).status).toBe(403);
  allowed = false;
  expect((await bootPagesFrame(new Request(bootUrl, { headers: { "Sec-Fetch-Dest": "iframe" } }), bootUrl, perDocPlat)).status).toBe(403);
  allowed = true;

  // Same-origin X-Erga-Pass header authenticates subresources & x-erga-page navigations and is stripped before DO forwarding.
  const call = (path: string, headers: Record<string, string>) =>
    respond(
      pagesRoutes({ owner: "ada", id: "abcd1234" }),
      new Request(`https://abcd1234-ada.erga-pages.example/ada/notes/${path}`, { headers }),
      perDocPlat
    );
  asked.length = 0;
  const css = await call("style.css", { "Sec-Fetch-Site": "same-origin", [PASS_HEADER]: cookieVal });
  expect([css.status, await css.text(), asked[0].headers.has(PASS_HEADER)]).toEqual([200, "body{color:red}", false]);
  const nav = await call("index.html", { "Sec-Fetch-Site": "same-origin", [PAGE_HEADER]: "1", [PASS_HEADER]: cookieVal });
  expect([nav.status, (await nav.text()).includes("erga-hello")]).toEqual([200, true]);
  // Cross-site X-Erga-Pass is rejected.
  expect((await call("style.css", { "Sec-Fetch-Site": "cross-site", [PASS_HEADER]: cookieVal })).status).toBe(403);
  // Removed user with X-Erga-Pass is refused.
  allowed = false;
  expect((await call("style.css", { "Sec-Fetch-Site": "same-origin", [PASS_HEADER]: cookieVal })).status).toBe(403);
});

test("POST /d/<id>/api/pass mints a fresh 60s bootstrap pass for viewers and public docs, refusing cross-origin, unshared, and signed-out private", async () => {
  const s = server();
  const ada = await person(s, "ada-pass");
  const bob = await person(s, "bob-pass");
  const id = await ada.make();

  // Signed-in owner on same origin gets a valid 60s pass with no-store.
  const ok = await ada.get(`/d/${id}/api/pass`, { method: "POST", headers: { Origin: ada.origin } });
  expect([ok.status, ok.headers.get("cache-control")]).toEqual([200, "no-store"]);
  const body = (await ok.json()) as { pass?: string };
  expect(typeof body.pass).toBe("string");
  expect((await readPagesBoot(s.platform.secret, body.pass!, ada.login, id))?.login).toBe(ada.login);

  // Cross-origin POST is refused (CSRF).
  const cross = await ada.get(`/d/${id}/api/pass`, { method: "POST", headers: { Origin: "https://evil.example" } });
  expect(cross.status).toBe(403);

  // Unshared signed-in user is refused.
  const bobFail = await bob.get(`/d/${id}/api/pass`, { method: "POST", headers: { Origin: bob.origin } });
  expect(bobFail.status).toBe(403);

  // Signed-out caller: 401 while private, 200 after public sharing is enabled.
  const privOut = await s.fetch(`/d/${id}/api/pass`, { method: "POST", headers: { ...signedOut(), Origin: ada.origin } });
  expect(privOut.status).toBe(401);
  await ada.tool("share_document", { document: id, login: "*", role: "viewer" });
  const pubOut = await s.fetch(`/d/${id}/api/pass`, { method: "POST", headers: { ...signedOut(), Origin: ada.origin } });
  expect(pubOut.status).toBe(200);
  const pubBody = (await pubOut.json()) as { pass?: string };
  expect((await readPagesBoot(s.platform.secret, pubBody.pass!, ada.login, id))?.login).toBeUndefined();
});
