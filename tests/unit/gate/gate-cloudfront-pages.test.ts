// Runtime tests for the inline AWS documents' CloudFront Function (`buildPagesFunction` in gate/build.ts):
// serves only the public parent-fetch loader HTML and `/erga-sw.js` with zero cookies and zero origin hits,
// returns 403 for direct non-navigation file requests and rogue service-worker scripts, and stays under 10,240 B.

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { buildPagesFunction, FUNCTION_MAX, refused } from "../../../gate/build.ts";
import { SHELL } from "../../helpers/gate-mounts.ts";

test("inline GatePages CloudFront Function serves loader and /erga-sw.js with zero cookies, valid CSP, and 403 for direct files", async () => {
  const deployed = await buildPagesFunction({ shell: SHELL, https: true }, false, () => {});
  expect(new TextEncoder().encode(deployed).length).toBeLessThanOrEqual(FUNCTION_MAX);
  expect(refused(deployed)).toEqual([]);
  expect(deployed).not.toContain("export");
  expect(deployed).not.toContain("127.0.0.1");

  const dir = mkdtempSync(join(tmpdir(), "erga-cf-pages-"));
  try {
    const modCode = await buildPagesFunction({ shell: SHELL, https: true }, true);
    const file = join(dir, "pages.mjs");
    writeFileSync(file, modCode);
    const { handler } = (await import(file)) as { handler: (e: unknown) => Record<string, any> };
    const req = (uri: string, method = "GET", headers: Record<string, string> = {}) => ({
      request: {
        method,
        uri,
        headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, { value: v }])),
      },
    });

    // /erga-sw.js (GET and HEAD): 200, Service-Worker-Allowed: /, no cookies, HEAD omits body.
    const sw = handler(req("/erga-sw.js", "GET", { "service-worker": "script" }));
    expect(sw.statusCode).toBe(200);
    expect(sw.headers["content-type"].value).toContain("text/javascript");
    expect(sw.headers["service-worker-allowed"].value).toBe("/");
    expect(sw.headers.vary.value).toBe("Sec-Fetch-Mode, Sec-Fetch-Dest, Service-Worker");
    expect(sw.cookies).toBeUndefined();
    expect(sw.body.data).toContain("erga-pf-loader-v1");
    const swHead = handler(req("/erga-sw.js", "HEAD"));
    expect([swHead.statusCode, swHead.body]).toEqual([200, undefined]);

    // Rogue service-worker script registration (including mixed case / /erga-clear): 403.
    const rogue = handler(req("/ada/notes/sw.js", "GET", { "service-worker": "script", "sec-fetch-mode": "navigate" }));
    expect(rogue.statusCode).toBe(403);
    expect(rogue.headers.vary.value).toBe("Sec-Fetch-Mode, Sec-Fetch-Dest, Service-Worker");
    expect(handler(req("/erga-clear", "GET", { "service-worker": " Script " })).statusCode).toBe(403);

    // /erga-clear (GET): 200 HTML with no-store, clears SW/caches and posts erga-cleared to parent; zero cookies.
    const clear = handler(req("/erga-clear", "GET", { "sec-fetch-dest": "iframe" }));
    expect(clear.statusCode).toBe(200);
    expect(clear.headers["cache-control"].value).toBe("no-store");
    expect(clear.cookies).toBeUndefined();
    expect(clear.body.data).toContain("erga-pf-clear");
    expect(clear.body.data).toContain("erga-cleared");

    // Document navigation (iframe / navigate) and /erga-loader: identical public loader HTML, matching SHA-256 CSP, zero cookies.
    const nav = handler(req("/ada/notes/index.html", "GET", { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }));
    const loader = handler(req("/erga-loader", "GET"));
    expect([nav.statusCode, loader.statusCode]).toEqual([200, 200]);
    expect(nav.body.data).toBe(loader.body.data);
    expect(nav.cookies).toBeUndefined();
    const scriptBody = /<script>([\s\S]+)<\/script>$/.exec(nav.body.data)?.[1] ?? "";
    const hash = createHash("sha256").update(scriptBody).digest("base64");
    expect(nav.headers["content-security-policy"].value).toContain(`script-src 'sha256-${hash}'`);
    expect(nav.headers["content-security-policy"].value).toContain(`frame-ancestors https://${SHELL}`);
    expect(nav.headers.vary.value).toBe("Sec-Fetch-Mode, Sec-Fetch-Dest, Service-Worker");

    // Direct non-navigation file requests and POST: 403, never forwarded to an origin.
    expect(handler(req("/ada/notes/style.css", "GET", { "sec-fetch-dest": "style", "sec-fetch-mode": "no-cors" })).statusCode).toBe(403);
    expect(handler(req("/ada/notes/secret.json", "GET", { "sec-fetch-dest": "empty" })).statusCode).toBe(403);
    expect(handler(req("/ada/notes/index.html", "POST", { "sec-fetch-mode": "navigate" })).statusCode).toBe(403);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
