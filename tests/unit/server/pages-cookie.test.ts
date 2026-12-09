// Raw file & PDF serving on the app host (server/documents/view.ts), viewer favicons & og:image (server/pages/viewer.ts),
// zero frame cookies/passes on pages origins, and Worker vs CloudFront gate parity for pages-origin loader forwarding.

import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, mock, test } from "bun:test";
import { buildFunction } from "../../../gate/build.ts";
import { GATE_COOKIES, type Config } from "../../../gate/core.ts";
import { handle as webGate } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { useAssets } from "../../../server/pages/index.ts";
import { person, server } from "../../helpers/app";

afterAll(() => useAssets(null));

test("raw files, inline PDFs (without sandbox), favicons via /d/<id>/doc/, pass-free public og:image on the app host, and zero frame cookies", async () => {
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

  // Viewer head: favicon uses same-origin /d/<id>/doc/, og:image uses pass-free public path, zero erga-pass.
  const viewerHtml = await (await p.get(address)).text();
  expect(viewerHtml).toContain(`<link rel="icon" href="/d/${id}/doc/fav.png">`);
  expect(viewerHtml).toContain(`<meta property="og:image" content="${p.origin}${address}/cover.png">`);
  expect(viewerHtml).not.toContain("/t/");
  expect(viewerHtml).not.toContain("erga-pass");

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

  // Pages origin serves only the public parent-fetch loader and /erga-clear with zero Set-Cookie headers.
  const pagesOrigin = new URL(/<meta name="erga-pages" content="([^"]+)"/.exec(viewerHtml)![1]).origin;
  const loader = await s.fetch(`${pagesOrigin}${address}/index.html`, {
    headers: { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "iframe" },
  });
  expect([loader.status, loader.headers.getSetCookie()]).toEqual([200, []]);
  const clear = await s.fetch(`${pagesOrigin}/erga-clear`);
  expect([clear.status, clear.headers.get("cache-control"), clear.headers.get("referrer-policy"), clear.headers.getSetCookie()]).toEqual([
    200,
    "private, no-store",
    "no-referrer",
    [],
  ]);
  expect(clear.headers.get("content-security-policy")).toMatch(/^frame-ancestors /);
  const clearHtml = await clear.text();
  expect(clearHtml).not.toContain(',"*"');
});

test("Worker and CloudFront gates have identical parity: both forward pages-origin requests unauthenticated with Sec-Fetch-* while stripping gate cookies", async () => {
  const KEY = "parity-gate-key-1234567890";
  const cfg: Config = {
    key: KEY,
    shell: "erga.example.com",
    content: "pages.example.net",
    https: true,
    open: false,
    idp: { sso: { authorize: "https://idp.example.com/authorize", client: "c1", scope: "openid email profile" } },
    agents: "oauth",
    redirects: [],
  };
  expect(GATE_COOKIES(cfg)).toEqual(["__Host-erga", "__Host-signin", "__Host-out"]);

  // 1. Worker mount (gate/mounts/web.ts)
  let webGot: Request | null = null;
  const targetUrl = "https://abcd1234-ada.pages.example.net/ada/notes/index.html";
  const webRes = await webGate(
    new Request(targetUrl, {
      headers: {
        cookie: "__Host-erga=stale; other=keep",
        "sec-fetch-mode": "navigate",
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
  expect(webGot!.headers.get("cookie") ?? "").not.toContain("__Host-erga=");
  expect(webGot!.headers.get("sec-fetch-mode")).toBe("navigate");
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
      querystring: {},
      headers: {
        host: { value: "abcd1234-ada.pages.example.net" },
        "sec-fetch-mode": { value: "navigate" },
        "sec-fetch-dest": { value: "iframe" },
        "sec-fetch-site": { value: "cross-site" },
      },
      cookies: {
        "__Host-erga": { value: "stale" },
        other: { value: "keep" },
      },
    },
  });
  expect(cfOut.statusCode).toBeUndefined();
  expect(cfOut.cookies["__Host-erga"]).toBeUndefined();
  expect(cfOut.headers["sec-fetch-mode"]?.value).toBe("navigate");
  expect(cfOut.headers["sec-fetch-dest"]?.value).toBe("iframe");
  expect(cfOut.headers["sec-fetch-site"]?.value).toBe("cross-site");
});
