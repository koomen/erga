// What every answer tells a browser about how it may use it (server/security.ts): HSTS over HTTPS, the site's own
// origin framed only by itself, its pages' policy; a document's own HTML keeps its policy; the pages origin names its
// viewer itself. tests/e2e/security/boundaries.e2e.ts checks each kind of page on a running server.
import { expect, test } from "bun:test";
import * as Schema from "effect/Schema";
import { signed } from "../../../server/signed.ts";
import { FRAME_POLICY, HSTS, PAGE_POLICY, withSecurity } from "../../../server/security.ts";

const html = (headers: Record<string, string> = {}) =>
  new Response("<!doctype html><p>x</p>", { headers: { "Content-Type": "text/html; charset=utf-8", ...headers } });
const at = (u: string) => new URL(u);

test("a page of the site's own: no other site's frame, no plugins, no <base> elsewhere, and HTTPS only", async () => {
  const r = withSecurity(html(), at("https://erga.dev/docs"), "site");
  expect(r.headers.get("content-security-policy")).toBe(PAGE_POLICY);
  expect(PAGE_POLICY).toContain("frame-ancestors 'self'");
  expect(PAGE_POLICY).toContain("object-src 'none'");
  expect(PAGE_POLICY).toContain("base-uri 'self'");
  expect(r.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  expect(r.headers.get("strict-transport-security")).toBe(HSTS);
  expect(HSTS).toBe("max-age=31536000; includeSubDomains");
  expect(await r.text()).toBe("<!doctype html><p>x</p>");
});

test("on this machine, no HSTS (it would hold localhost to HTTPS for a year)", () => {
  for (const u of [
    "http://localhost:4712/docs",
    "https://localhost:4712/docs",
    "http://127.0.0.1:4400/",
    "https://abcd1234-ada.localhost:4712/t/x/",
  ]) {
    expect(withSecurity(html(), at(u), "site").headers.get("strict-transport-security"), u).toBeNull();
  }
});

test("anything else of the site's own (JSON, a file): the frame rule only", () => {
  const r = withSecurity(Response.json({ ok: true }), at("https://erga.dev/api/release"), "site");
  expect(r.headers.get("content-security-policy")).toBe(FRAME_POLICY);
  expect(r.headers.get("x-frame-options")).toBe("SAMEORIGIN");
});

test("a document's own HTML keeps its own policy: its sandbox, and the frame rule added; the homepage's, as it is", () => {
  const file = withSecurity(html({ "Content-Security-Policy": "sandbox" }), at("https://erga.dev/d/abcd1234/doc/index.html"), "site");
  expect(file.headers.get("content-security-policy")).toBe(`sandbox, ${FRAME_POLICY}`);
  const home = withSecurity(html({ "Content-Security-Policy": "frame-ancestors 'self'" }), at("https://erga.dev/"), "site");
  expect(home.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
  expect(home.headers.get("x-frame-options")).toBe("SAMEORIGIN");
});

test("a document's page on its pages origin: its own frame rule (its viewer), nothing of the site's, and HTTPS only", () => {
  const r = withSecurity(
    html({ "Content-Security-Policy": "frame-ancestors https://erga.dev" }),
    at("https://abcd1234-ada.erga-pages.dev/t/x/index.html"),
    "pages"
  );
  expect(r.headers.get("content-security-policy")).toBe("frame-ancestors https://erga.dev");
  expect(r.headers.get("x-frame-options")).toBeNull();
  expect(r.headers.get("strict-transport-security")).toBe(HSTS);
});

test("a WebSocket's answer goes as it is", () => {
  const ws = { status: 101, headers: new Headers() } as Response;
  expect(withSecurity(ws, at("https://erga.dev/d/abcd1234/room"), "site")).toBe(ws);
});

test("parent-fetch strips cookies before forwarding to the document host", async () => {
  const { serveParentFetchFile } = await import("../../../server/documents/pages-origin.ts");
  let seen: Request | null = null;
  const platform = {
    secret: "s",
    directory: {
      get: async () => ({ id: "abcd1234", owner: "ada", slug: "notes" }),
      access: async () => "owner",
    },
    docs: {
      fetch: async (_: unknown, r: Request) => {
        seen = r;
        return new Response("x", { headers: { "Content-Type": "text/plain" } });
      },
    },
  } as never;
  const url = new URL("https://erga.dev/d/abcd1234/files/data.txt");
  const r = await serveParentFetchFile(
    new Request(url, { headers: { Cookie: "tossed=1; __Host-erga=secret", "X-Erga-Parent-Fetch": "1", "Sec-Fetch-Site": "same-origin" } }),
    url,
    "abcd1234",
    "data.txt",
    { login: "ada", name: "Ada" },
    platform
  );
  expect(await r.text()).toBe("x");
  expect(seen!.headers.get("cookie")).toBeNull();
});

test("parent-fetch file reads by a share link's reader, signed out, ask if the link is live, make 0 docs.view calls, and strip forged browser headers", async () => {
  const { serveParentFetchFile } = await import("../../../server/documents/pages-origin.ts");
  let seen: Request | null = null;
  let viewCalls = 0;
  let live = true;
  // The cookie of a browser that opened the document's share link signed out (server/documents/link-reader.ts).
  const held = signed("link-reader", Schema.Struct({ doc: Schema.String, hash: Schema.String }), 60);
  const Cookie = `__Host-erga_link_abcd1234=${await held.seal("s", { doc: "abcd1234", hash: "h" })}`;
  const platform = {
    secret: "s",
    directory: {
      get: async () => ({ id: "abcd1234", owner: "ada", slug: "notes" }),
      signedOutLinks: async () => true,
      links: { live: async (l: { doc: string; hash: string }) => live && l.doc == "abcd1234" && l.hash == "h" },
    },
    docs: {
      view: async () => {
        viewCalls++;
        return { role: "viewer", name: null, ver: "v1", file: "index.html", canonical: "" };
      },
      fetch: async (_: unknown, r: Request) => {
        seen = r;
        return new Response("x", { headers: { "Content-Type": "text/plain" } });
      },
    },
  } as never;
  const url = new URL("https://erga.dev/d/abcd1234/files/data.txt");
  const r = await serveParentFetchFile(
    new Request(url, {
      headers: {
        "X-Erga-Parent-Fetch": "1",
        "Sec-Fetch-Site": "same-origin",
        "x-erga-who": '{"login":"ada"}',
        "x-erga-access": "edit",
        "x-erga-shares": "0",
        Cookie,
      },
    }),
    url,
    "abcd1234",
    "data.txt",
    null,
    platform
  );
  expect([r.status, viewCalls]).toEqual([200, 0]);
  expect(seen!.headers.get("x-erga-checked")).toBe("files");
  expect(seen!.headers.get("x-erga-who")).toBeNull();
  expect(seen!.headers.get("x-erga-access")).toBeNull();
  expect(seen!.headers.get("x-erga-shares")).toBeNull();

  // The link is no longer the document's, or the browser opened none: a forged x-erga-checked from the browser -> 401
  // before touching DO.
  seen = null;
  for (const cookie of [{ Cookie }, {}] as Record<string, string>[]) {
    live = !("Cookie" in cookie);
    const denied = await serveParentFetchFile(
      new Request(url, {
        headers: { "X-Erga-Parent-Fetch": "1", "Sec-Fetch-Site": "same-origin", "x-erga-checked": "files", ...cookie },
      }),
      url,
      "abcd1234",
      "data.txt",
      null,
      platform
    );
    expect([denied.status, viewCalls, seen]).toEqual([401, 0, null]);
  }
});

test("the app's pages run only the scripts the server wrote in: each <script> has this answer's nonce, new at each answer", async () => {
  const page = () => withSecurity(html(), at("https://erga.dev/docs"), "site", true);
  const made = (body: string) =>
    withSecurity(new Response(body, { headers: { "Content-Type": "text/html" } }), at("https://erga.dev/docs"), "site", true);
  const r = made(
    `<head><script>a()</script><script type="module" src="/_erga/x.js"></script></head><body><p>&lt;script&gt;b()&lt;/script&gt;</p><script>var s = "<script>";</script></body>`
  );
  const policy = r.headers.get("content-security-policy")!;
  const nonce = /'nonce-([^']+)'/.exec(policy)![1];
  expect(policy).toBe(`${PAGE_POLICY}; script-src 'nonce-${nonce}' 'strict-dynamic'`);
  const body = await r.text();
  // (The last is the text in the last script's code.)
  expect(body.match(/<script\b[^>]*>/g)).toEqual([
    `<script nonce="${nonce}">`,
    `<script type="module" src="/_erga/x.js" nonce="${nonce}">`,
    `<script nonce="${nonce}">`,
    "<script>",
  ]);
  // The text that only looks like a script (escaped, or in a script's own code) is left as it is.
  expect(body).toContain("<p>&lt;script&gt;b()&lt;/script&gt;</p>");
  expect(body).toContain(`var s = "<script>";`);
  const other = /'nonce-([^']+)'/.exec(page().headers.get("content-security-policy")!)![1];
  expect(other).not.toBe(nonce);
  expect(nonce.length).toBeGreaterThanOrEqual(22);
  // A 304's headers would replace the page's: none go on it.
  expect(
    withSecurity(new Response(null, { status: 304 }), at("https://erga.dev/docs"), "site", true).headers.get("content-security-policy")
  ).toBeNull();
});
