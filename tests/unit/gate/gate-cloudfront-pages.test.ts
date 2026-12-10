// Runtime tests for the inline AWS documents' CloudFront Functions (`buildPagesFunctions` in gate/build.ts):
// `GatePages` (`*`) serves only the public parent-fetch loader HTML and `/erga-clear`, `GatePagesSw` (`/erga-sw.js`)
// serves `/erga-sw.js`, both with zero cookies and zero origin hits, returning 403 for direct non-navigation file
// requests, cross-function paths, and rogue service-worker scripts, and each staying well under 10,240 B.

import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { expect, test } from "bun:test";
import { gateHash, gateInputPaths } from "../../../deploy/gate-hash.ts";
import { ROOT } from "../../../deploy/root.ts";
import { buildPagesFunctions, FUNCTION_MAX, refused } from "../../../gate/build.ts";
import PAGES_INLINE from "../../../gate/inputs.json";
import { SHELL } from "../../helpers/gate-mounts.ts";

test("inline GatePages and GatePagesSw CloudFront Functions serve loader and /erga-sw.js with zero cookies, valid CSP, and 403 for direct files", async () => {
  const deployed = await buildPagesFunctions({ shell: SHELL, https: true }, false, () => {});
  for (const code of [deployed.pages, deployed.sw]) {
    expect(new TextEncoder().encode(code).length).toBeLessThanOrEqual(FUNCTION_MAX);
    expect(refused(code)).toEqual([]);
    expect(code).not.toContain("export");
    expect(code).not.toContain("127.0.0.1");
  }

  const dir = mkdtempSync(join(tmpdir(), "erga-cf-pages-"));
  try {
    const modCode = await buildPagesFunctions({ shell: SHELL, https: true }, true);
    const pagesFile = join(dir, "pages.mjs");
    const swFile = join(dir, "pages-sw.mjs");
    writeFileSync(pagesFile, modCode.pages);
    writeFileSync(swFile, modCode.sw);
    const { handler } = (await import(pagesFile)) as { handler: (e: unknown) => Record<string, any> };
    const { handler: swHandler } = (await import(swFile)) as { handler: (e: unknown) => Record<string, any> };
    const req = (uri: string, method = "GET", headers: Record<string, string> = {}) => ({
      request: {
        method,
        uri,
        headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, { value: v }])),
      },
    });

    // GatePagesSw /erga-sw.js (GET and HEAD): 200, Service-Worker-Allowed: /, no cookies, HEAD omits body; other methods/paths 403.
    const sw = swHandler(req("/erga-sw.js", "GET", { "service-worker": "script" }));
    expect(sw.statusCode).toBe(200);
    expect(sw.headers["content-type"].value).toContain("text/javascript");
    expect(sw.headers["service-worker-allowed"].value).toBe("/");
    expect(sw.headers.vary.value).toBe("Sec-Fetch-Mode, Sec-Fetch-Dest, Service-Worker");
    expect(sw.cookies).toBeUndefined();
    expect(sw.body.data).toContain("erga-pf-loader-v1");
    const swHead = swHandler(req("/erga-sw.js", "HEAD"));
    expect([swHead.statusCode, swHead.body]).toEqual([200, undefined]);
    expect(swHandler(req("/erga-sw.js", "OPTIONS")).statusCode).toBe(403);
    expect(swHandler(req("/erga-sw.js", "POST")).statusCode).toBe(403);
    expect(swHandler(req("/ada/notes/index.html", "GET", { "sec-fetch-mode": "navigate" })).statusCode).toBe(403);
    // GatePages refuses /erga-sw.js directly (PagesDistribution routes /erga-sw.js to GatePagesSw).
    expect(handler(req("/erga-sw.js", "GET", { "sec-fetch-mode": "navigate" })).statusCode).toBe(403);

    // Rogue service-worker script registration (including mixed case / /erga-clear): 403.
    const rogue = handler(req("/ada/notes/sw.js", "GET", { "service-worker": "script", "sec-fetch-mode": "navigate" }));
    expect(rogue.statusCode).toBe(403);
    expect(rogue.headers.vary.value).toBe("Sec-Fetch-Mode, Sec-Fetch-Dest, Service-Worker");
    expect(handler(req("/erga-clear", "GET", { "service-worker": " Script " })).statusCode).toBe(403);

    // /erga-clear (GET): 200 HTML with no-store, frame-ancestors CSP, named postMessage origin; zero cookies.
    const clear = handler(req("/erga-clear", "GET", { "sec-fetch-dest": "iframe" }));
    expect(clear.statusCode).toBe(200);
    expect(clear.headers["cache-control"].value).toBe("no-store");
    expect(clear.headers["content-security-policy"].value).toBe(`frame-ancestors https://${SHELL}`);
    expect(clear.headers["referrer-policy"].value).toBe("no-referrer");
    expect(clear.cookies).toBeUndefined();
    expect(clear.body.data).toContain("erga-pf-clear");
    expect(clear.body.data).toContain("erga-cleared");
    expect(clear.body.data).toContain(`"https://${SHELL}"`);
    expect(clear.body.data).not.toContain(',"*"');
    expect(clear.headers["x-content-type-options"].value).toBe("nosniff");
    expect(handler(req("/erga-clear", "POST")).statusCode).toBe(403);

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

test("gateHash covers every repo file actually loaded by gate/build.ts (GatePages)", async () => {
  const loaded = new Set<string>();
  const origBuild = Bun.build;
  (Bun as unknown as { build: typeof Bun.build }).build = (async (opts: Parameters<typeof Bun.build>[0]) => {
    const res = await origBuild({ ...opts, metafile: true } as Parameters<typeof Bun.build>[0]);
    const meta = (res as { metafile?: { inputs?: Record<string, unknown> } }).metafile;
    for (const p of Object.keys(meta?.inputs ?? {})) {
      const rel = relative(ROOT, resolve(process.cwd(), p)).split("\\").join("/");
      if (!rel.startsWith("..") && !rel.startsWith("/") && !rel.includes("node_modules/")) loaded.add(rel);
    }
    return res;
  }) as typeof Bun.build;
  try {
    await buildPagesFunctions({ shell: SHELL, https: true }, false, () => {});
  } finally {
    (Bun as unknown as { build: typeof Bun.build }).build = origBuild;
  }

  expect(loaded.has(PAGES_INLINE.loader)).toBe(true);
  expect(loaded.has(PAGES_INLINE.sw)).toBe(true);
  const hashed = new Set(gateInputPaths());
  const missing = [...loaded].filter((p) => !hashed.has(p)).sort();
  expect(missing).toEqual([]);
  // Every file in gateInputPaths() is either loaded by Bun.build or the builder/manifest itself (no server-only gate/ files).
  const expectedOnly = new Set([...loaded, "gate/build.ts", "gate/inputs.json"]);
  const extra = [...hashed].filter((p) => !expectedOnly.has(p)).sort();
  expect(extra).toEqual([]);
});

test("changing either inlined pages script or a transitive shared import changes gateHash", () => {
  const tmp = mkdtempSync(join(tmpdir(), "erga-gate-inputs-"));
  try {
    const inputs = gateInputPaths();
    for (const rel of inputs) {
      const dst = join(tmp, rel);
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(join(ROOT, rel), dst);
    }
    const gateDir = join(tmp, "gate");
    const base = gateHash(gateDir, tmp);
    expect(base).toBe(gateHash());

    for (const rel of [PAGES_INLINE.loader, PAGES_INLINE.sw, "shared/offline.ts"]) {
      const file = join(tmp, rel);
      const orig = readFileSync(file, "utf8");
      writeFileSync(file, `${orig}\n// gate-hash-probe\n`);
      expect(gateHash(gateDir, tmp)).not.toBe(base);
      writeFileSync(file, orig);
      expect(gateHash(gateDir, tmp)).toBe(base);
    }

    // Adding a new transitive relative import inside an inline script is picked up automatically without editing deploy/gate-hash.ts.
    const extra = join(tmp, "shared/extra-edge-probe.ts");
    writeFileSync(extra, "export const PROBE = 1;\n");
    const loaderPath = join(tmp, PAGES_INLINE.loader);
    writeFileSync(loaderPath, `import { PROBE } from "../../shared/extra-edge-probe";\nvoid PROBE;\n${readFileSync(loaderPath, "utf8")}`);
    expect(gateInputPaths(gateDir, tmp)).toContain("shared/extra-edge-probe.ts");
    const withExtra1 = gateHash(gateDir, tmp);
    writeFileSync(extra, "export const PROBE = 2;\n");
    expect(gateHash(gateDir, tmp)).not.toBe(withExtra1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
