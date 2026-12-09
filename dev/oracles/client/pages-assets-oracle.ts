// Oracle for server/pages/assets.ts: manifest loading & release settling, helpers & libraryOf,
// serveLibrary headers & 304, frameScripts SRI import map & preload dedup, and serveAsset / largeShared
// private-blob isolation security boundary.
// Imported by dev/oracles/client/client-offline-sw-cache.oracle.test.ts.

import { Effect } from "effect";
import type { BlobStore } from "../../../document/store/blobs.ts";
import { respond } from "../../../server/http.ts";
import {
  asset,
  assetManifest,
  assetScripts,
  editorShell,
  fontTags,
  frameScripts,
  isAssetPath,
  libraryOf,
  loadAssets,
  scriptTag,
  serveAsset,
  serveLibrary,
  styleTag,
  useAssets,
} from "../../../server/pages/assets.ts";
import type { Platform } from "../../../server/platform.ts";
import type { AssetManifest } from "../../../shared/assets.ts";
import { sha256Hex } from "../../../shared/bytes.ts";
import { defineOracle, pass, violation } from "../index.ts";

const APP = "https://erga.example";

type AssetsScenario = "loadAndHelpers" | "serveLibraryAndFrameScripts" | "serveAssetAndPrivateBlobIsolation";

function memoryBlobs(entries: Record<string, Uint8Array>): BlobStore {
  return {
    head: async (hash) => (entries[hash] ? { size: entries[hash]!.byteLength } : null),
    get: async (hash, range) => {
      const data = entries[hash];
      if (!data) return null;
      if (range) return { body: data.subarray(range.start, range.end + 1), size: data.byteLength, range };
      return { body: data, size: data.byteLength };
    },
    bytes: async (hash) => entries[hash] ?? null,
    put: async () => {},
  };
}

defineOracle<{ scenario: AssetsScenario }, { scenario: AssetsScenario }, null>({
  id: "server.pages-assets",
  owns: ["server/pages/assets.ts"],
  law: {
    id: "server.pages-assets.law",
    statement:
      "loadAssets caches manifest once for deployed releases and reloads in dev while ignoring failed/malformed fetches; libraryOf uses Object.hasOwn; serveLibrary serves text.js registration and module imports with exact/weak 304 and CORS/CORP/nosniff headers; frameScripts emits deduped preloads and SRI map only for manifest.frame entries with integrity; serveAsset sets immutable headers on 200/304 and no-store on errors, and largeShared serves blobs ONLY when both path and sha256 appear in manifest.shared (never arbitrary private user blobs).",
    authority: "server/pages/assets.ts",
  },
  histories: {
    fixed: [
      { name: "load-and-helpers", history: { scenario: "loadAndHelpers" } },
      { name: "serve-library-and-frame-scripts", history: { scenario: "serveLibraryAndFrameScripts" } },
      { name: "serve-asset-and-private-blob-isolation", history: { scenario: "serveAssetAndPrivateBlobIsolation" } },
    ],
  },
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const prior = assetManifest();
        const savedErr = console.error;
        const errors: unknown[] = [];
        console.error = (...a: unknown[]) => errors.push(a);
        const ok = (cond: boolean, detail: string) => observe("check", { ok: cond, detail: cond ? "ok" : detail });

        const sampleManifest = (v: string, extraShared?: AssetManifest["shared"]): AssetManifest => ({
          files: {
            "page.js": `/_erga/page-${v}.js`,
            "style.css": `/_erga/style-${v}.css`,
            "frame.js": `/_erga/frame-${v}.js`,
            "text.js": `/_erga/text-${v}.js`,
            "steps.js": `/_erga/steps-${v}.js`,
            "tools.js": `/_erga/tools-${v}.js`,
            "inter.css": `/_erga/inter-${v}.css`,
          },
          deps: {
            "page.js": [`/_erga/chunk-${v}.js`],
            "frame.js": [`/_erga/shared-chunk-${v}.js`],
            "text.js": [`/_erga/shared-chunk-${v}.js`, `/_erga/text-only-${v}.js`],
            "tools.js": [`/_erga/tools-chunk-${v}.js`],
          },
          frame: [`/_erga/frame-${v}.js`, `/_erga/text-${v}.js`, `/_erga/no-sri-${v}.js`],
          integrity: {
            [`/_erga/frame-${v}.js`]: `sha384-frame-${v}`,
            [`/_erga/text-${v}.js`]: `sha384-text-${v}`,
            [`/_erga/tools-${v}.js`]: `sha384-tools-${v}`,
            [`/_erga/outside-frame-${v}.js`]: `sha384-outside-${v}`,
          },
          fonts: { css: `@font-face{src:url(/_erga/inter-${v}.woff2)}`, preload: `/_erga/inter-${v}.woff2` },
          shell: { style: `.shell{--v:${v}}`, body: `<div id="shell-${v}"></div>` },
          ...(extraShared ? { shared: extraShared } : {}),
        });

        try {
          if (plan.scenario == "loadAndHelpers") {
            useAssets(null);
            const beforeLoadOk =
              assetManifest() === null &&
              isAssetPath("/_erga/a.js") === true &&
              isAssetPath("/erga/a.js") === false &&
              asset("page.js") == "/_erga/page.js" &&
              JSON.stringify(assetScripts("page.js")) == '["/_erga/page.js"]' &&
              scriptTag("page.js") == '<script type="module" src="/_erga/page.js"></script>' &&
              styleTag() == '<link rel="stylesheet" href="/_erga/style.css">' &&
              fontTags(false) == "" &&
              fontTags(true) == "" &&
              JSON.stringify(editorShell()) == '{"style":"","body":""}' &&
              libraryOf("/erga/room.js") == "room.js" &&
              libraryOf("/erga/text.js") == "text.js" &&
              libraryOf("/erga/steps.js") == "steps.js" &&
              libraryOf("/erga/unknown.js") === null &&
              libraryOf("/_erga/room.js") === null &&
              libraryOf("/xxxx/room.js") === null &&
              libraryOf("/erga/toString") === null &&
              libraryOf("/erga/constructor") === null;

            // Missing platform.assets is a safe no-op.
            await loadAssets({} as Platform);
            const noAssetsStillNull = assetManifest() === null;

            // Failed fetch (404) cancels body, logs error once when manifest is null, and does NOT settle.
            let cancelled = 0;
            let assetCalls = 0;
            const seenUrls: string[] = [];
            let nextResp: () => Promise<Response> = async () => {
              const stream = new ReadableStream({
                cancel() {
                  cancelled++;
                },
              });
              return new Response(stream, { status: 404 });
            };
            const devPlatform = {
              assets: async (req: Request) => {
                assetCalls++;
                seenUrls.push(req.url);
                return nextResp();
              },
            } as unknown as Platform;
            await loadAssets(devPlatform, "not a valid url");
            await loadAssets(devPlatform, "");
            const badUrlAnd404Ok =
              assetManifest() === null &&
              cancelled == 2 &&
              seenUrls.every((u) => u == "https://assets.invalid/manifest.json") &&
              errors.length == 2;

            // Malformed JSON or throwing assets() keeps manifest null.
            nextResp = async () => new Response("{bad", { status: 200 });
            await loadAssets(devPlatform, new URL("https://erga.example/page"));
            nextResp = async () => {
              throw new Error("boom");
            };
            await loadAssets(devPlatform, "https://erga.example/page");
            const malformedOk = assetManifest() === null && seenUrls.at(-1) == "https://erga.example/manifest.json";

            // Dev mode (no deploy.version): re-reads manifest on each call (v1 then v2), and preserves prior manifest on later 404.
            nextResp = async () => new Response(JSON.stringify(sampleManifest("v1")), { status: 200 });
            await loadAssets(devPlatform);
            const v1Loaded = asset("page.js") == "/_erga/page-v1.js";
            nextResp = async () => new Response(JSON.stringify(sampleManifest("v2")), { status: 200 });
            await loadAssets(devPlatform);
            const v2ReloadedInDev = asset("page.js") == "/_erga/page-v2.js";
            const errsBeforeMiss = errors.length;
            nextResp = async () => new Response("no", { status: 500 });
            await loadAssets(devPlatform);
            const keptV2OnMiss = asset("page.js") == "/_erga/page-v2.js" && errors.length == errsBeforeMiss;

            // Deployed release (platform.deploy.version set): settles once manifest loads, so subsequent loadAssets() skips fetch.
            const prodPlatform = {
              ...devPlatform,
              deploy: { version: "rel-1" },
            } as unknown as Platform;
            nextResp = async () => new Response(JSON.stringify(sampleManifest("prod1")), { status: 200 });
            await loadAssets(prodPlatform);
            const callsAtSettle = assetCalls;
            nextResp = async () => new Response(JSON.stringify(sampleManifest("prod2")), { status: 200 });
            await loadAssets(prodPlatform);
            const settledOnce = assetCalls == callsAtSettle && asset("page.js") == "/_erga/page-prod1.js";

            const helpersLoadedOk =
              JSON.stringify(assetScripts("page.js")) == '["/_erga/page-prod1.js","/_erga/chunk-prod1.js"]' &&
              JSON.stringify(assetScripts("style.css")) == '["/_erga/style-prod1.css"]' &&
              scriptTag("page.js") == '<script type="module" src="/_erga/page-prod1.js"></script>' &&
              styleTag() == '<link rel="stylesheet" href="/_erga/style-prod1.css">' &&
              fontTags(false) == '<style id="erga-fonts">@font-face{src:url(/_erga/inter-prod1.woff2)}</style>' &&
              fontTags(true) ==
                '<link rel="preload" as="font" type="font/woff2" crossorigin href="/_erga/inter-prod1.woff2"><style id="erga-fonts">@font-face{src:url(/_erga/inter-prod1.woff2)}</style>' &&
              JSON.stringify(editorShell()) == '{"style":".shell{--v:prod1}","body":"<div id=\\"shell-prod1\\"></div>"}';

            ok(
              beforeLoadOk &&
                noAssetsStillNull &&
                badUrlAnd404Ok &&
                malformedOk &&
                v1Loaded &&
                v2ReloadedInDev &&
                keptV2OnMiss &&
                settledOnce &&
                helpersLoadedOk,
              `load/helpers failed: bef=${beforeLoadOk} bad=${badUrlAnd404Ok} mal=${malformedOk} v1=${v1Loaded} v2=${v2ReloadedInDev} keep=${keptV2OnMiss} set=${settledOnce} help=${helpersLoadedOk}`
            );
          } else if (plan.scenario == "serveLibraryAndFrameScripts") {
            // Fallback frameScripts & serveLibrary when manifest is null.
            useAssets(null);
            const nullFs = frameScripts();
            const nullRoom = serveLibrary("room.js");
            const nullRoomBody = await (await respond(Effect.succeed(nullRoom), new Request(`${APP}/erga/room.js`), {} as Platform)).text();
            const nullOk =
              nullFs.src == "/erga/room.js" &&
              nullFs.integrity == "" &&
              JSON.stringify(nullFs.preload) == '["/_erga/frame.js"]' &&
              JSON.stringify(nullFs.text) == '["/_erga/text.js"]' &&
              JSON.stringify(nullFs.map) == "{}" &&
              nullFs.tools.src == "/_erga/tools.js" &&
              nullFs.tools.integrity == "" &&
              nullFs.fonts == "/_erga/inter.css" &&
              nullRoomBody == 'import "/_erga/frame.js";\n';

            // Manifest loaded: verify serveLibrary bodies, sanitized ETag, security headers, 304 vs 200, and frameScripts SRI + dedup.
            useAssets(sampleManifest("m9"));
            const textRes = serveLibrary("text.js");
            const textWeb = await respond(Effect.succeed(textRes), new Request(`${APP}/erga/text.js`), {} as Platform);
            const textBody = await textWeb.text();
            const roomRes = serveLibrary("room.js");
            const roomWeb = await respond(Effect.succeed(roomRes), new Request(`${APP}/erga/room.js`), {} as Platform);
            const roomBody = await roomWeb.text();
            const stepsWeb = await respond(Effect.succeed(serveLibrary("steps.js")), new Request(`${APP}/erga/steps.js`), {} as Platform);
            const stepsBody = await stepsWeb.text();

            const expectedRoomEtag = '"_ergaframe-m9.js"';
            const room304 = serveLibrary(
              "room.js",
              new Request(`${APP}/erga/room.js`, { headers: { "If-None-Match": `W/${expectedRoomEtag}` } })
            );
            const room304Web = await respond(Effect.succeed(room304), new Request(`${APP}/erga/room.js`), {} as Platform);
            const roomMiss = serveLibrary("room.js", new Request(`${APP}/erga/room.js`, { headers: { "If-None-Match": '"wrong"' } }));

            const libOk =
              textWeb.status == 200 &&
              textBody == "window.ergaEditor?.register({ text: true });\n" &&
              textWeb.headers.get("content-type") == "text/javascript; charset=utf-8" &&
              textWeb.headers.get("cache-control") == "no-cache" &&
              textWeb.headers.get("access-control-allow-origin") == "*" &&
              textWeb.headers.get("cross-origin-resource-policy") == "cross-origin" &&
              textWeb.headers.get("x-content-type-options") == "nosniff" &&
              roomBody == 'import "/_erga/frame-m9.js";\n' &&
              roomWeb.headers.get("etag") == expectedRoomEtag &&
              stepsBody == 'import "/_erga/steps-m9.js";\n' &&
              room304Web.status == 304 &&
              (await room304Web.text()) == "" &&
              room304Web.headers.get("content-type") == "text/javascript; charset=utf-8" &&
              room304Web.headers.get("etag") == expectedRoomEtag &&
              room304Web.headers.get("access-control-allow-origin") == "*" &&
              room304Web.headers.get("cross-origin-resource-policy") == "cross-origin" &&
              room304Web.headers.get("x-content-type-options") == "nosniff" &&
              roomMiss.status == 200;

            const fs = frameScripts();
            const fsOk =
              fs.src == "/erga/room.js" &&
              fs.integrity == "" &&
              JSON.stringify(fs.preload) == '["/_erga/frame-m9.js","/_erga/shared-chunk-m9.js"]' &&
              // shared-chunk-m9.js is already in preload so it MUST be deduped out of text!
              JSON.stringify(fs.text) == '["/_erga/text-m9.js","/_erga/text-only-m9.js"]' &&
              // map contains ONLY manifest.frame URLs that have integrity (no no-sri-m9.js, no outside-frame-m9.js)!
              JSON.stringify(fs.map) ==
                JSON.stringify({
                  "/_erga/frame-m9.js": "sha384-frame-m9",
                  "/_erga/text-m9.js": "sha384-text-m9",
                }) &&
              fs.tools.src == "/_erga/tools-m9.js" &&
              fs.tools.integrity == "sha384-tools-m9" &&
              JSON.stringify(fs.tools.preload) == '["/_erga/tools-chunk-m9.js"]' &&
              fs.fonts == "/_erga/inter-m9.css";

            ok(nullOk && libOk && fsOk, `lib/fs failed: null=${nullOk} lib=${libOk} fs=${fsOk}`);
          } else {
            // serveAsset + largeShared + private blob isolation security boundary.
            const sharedBytes = new TextEncoder().encode("0123456789shared-engine");
            const privateBytes = new TextEncoder().encode("TOP-SECRET-USER-BLOB");
            const sharedHash = await sha256Hex(sharedBytes);
            const privateHash = await sha256Hex(privateBytes);
            const missingHash = "a".repeat(64);
            const sharedPath = `/_erga/shared/${sharedHash}/engine.wasm`;
            const missingPath = `/_erga/shared/${missingHash}/missing.wasm`;
            const manifest = sampleManifest("s1", {
              "engine.wasm": {
                size: sharedBytes.byteLength,
                type: "application/wasm",
                about: "engine",
                sha256: sharedHash,
                at: sharedPath,
              },
              "missing.wasm": { size: 12, type: "application/wasm", about: "missing", sha256: missingHash, at: missingPath },
              "badhash.wasm": {
                size: privateBytes.byteLength,
                type: "application/wasm",
                about: "mismatch",
                sha256: "b".repeat(64),
                at: `/_erga/shared/${privateHash}/badhash.wasm`,
              },
            });

            useAssets(null);
            let blobGetCalls = 0;
            let blobsFactoryCalls = 0;
            const rawBlobs = memoryBlobs({ [sharedHash]: sharedBytes, [privateHash]: privateBytes });
            const blobs: BlobStore = {
              ...rawBlobs,
              get: async (h, r) => {
                blobGetCalls++;
                return rawBlobs.get(h, r);
              },
            };
            let foundCancelled = 0;
            const makeNotFound = () => {
              const res = new Response("not found", { status: 404, headers: { "Cache-Control": "public, max-age=999" } });
              const body = res.body;
              if (body) {
                const origCancel = body.cancel.bind(body);
                body.cancel = async (reason?: unknown) => {
                  foundCancelled++;
                  return origCancel(reason);
                };
              }
              return res;
            };
            const staticSharedPath = `/_erga/shared/${sharedHash}/static-hit.wasm`;
            const p = {
              assets: async (req: Request) => {
                const path = new URL(req.url).pathname;
                if (path == "/manifest.json") return new Response(JSON.stringify(manifest), { status: 200 });
                if (path == "/_erga/hit.js") return new Response("console.log(1)", { status: 200 });
                if (path == staticSharedPath) return new Response("static-bytes", { status: 200 });
                if (path == "/_erga/notmod.js") return new Response(null, { status: 304 });
                return makeNotFound();
              },
              blobs: () => {
                blobsFactoryCalls++;
                return blobs;
              },
              deploy: { version: "rel-s1" },
            } as unknown as Platform;

            // 1. Static asset 200 & 304 (including a /_erga/shared/<hash> static hit!) get immutable + CORS/CORP/nosniff without touching blobs.
            const r200 = await respond(serveAsset, new Request(`${APP}/_erga/hit.js`), p);
            const rStaticShared = await respond(serveAsset, new Request(`${APP}${staticSharedPath}`), p);
            const r304 = await respond(serveAsset, new Request(`${APP}/_erga/notmod.js`), p);
            const staticHitOk =
              r200.status == 200 &&
              (await r200.text()) == "console.log(1)" &&
              r200.headers.get("cache-control") == "public, max-age=31536000, immutable" &&
              r200.headers.get("access-control-allow-origin") == "*" &&
              r200.headers.get("cross-origin-resource-policy") == "cross-origin" &&
              r200.headers.get("x-content-type-options") == "nosniff" &&
              rStaticShared.status == 200 &&
              (await rStaticShared.text()) == "static-bytes" &&
              r304.status == 304 &&
              r304.headers.get("cache-control") == "public, max-age=31536000, immutable" &&
              blobsFactoryCalls == 0 &&
              blobGetCalls == 0;

            // 2. Non-shared 404 overwrites Cache-Control to no-store without invoking platform.blobs() or cancelling found.body.
            const cancelBefore404 = foundCancelled;
            const r404 = await respond(serveAsset, new Request(`${APP}/_erga/nope.js`), p);
            const plain404Ok =
              r404.status == 404 &&
              r404.headers.get("cache-control") == "no-store" &&
              blobsFactoryCalls == 0 &&
              foundCancelled == cancelBefore404;

            // 3. SECURITY TRAP: Private user blob in blob store MUST NEVER be served by hash (unlisted, no manifest.shared, or wrong path/sha256)!
            const noSharedPlatform = {
              assets: async (req: Request) =>
                new URL(req.url).pathname == "/manifest.json"
                  ? new Response(JSON.stringify(sampleManifest("no-shared")), { status: 200 })
                  : makeNotFound(),
              blobs: () => blobs,
            } as unknown as Platform;
            const rNoSharedMap = await respond(serveAsset, new Request(`${APP}/_erga/shared/${privateHash}/secret.bin`), noSharedPlatform);
            useAssets(null);
            const rPriv = await respond(serveAsset, new Request(`${APP}/_erga/shared/${privateHash}/secret.bin`), p);
            const rBadHash = await respond(serveAsset, new Request(`${APP}/_erga/shared/${privateHash}/badhash.wasm`), p);
            const rWrongPath = await respond(serveAsset, new Request(`${APP}/_erga/shared/${sharedHash}/renamed.wasm`), p);
            const isolationOk =
              rNoSharedMap.status == 404 &&
              rNoSharedMap.headers.get("cache-control") == "no-store" &&
              rPriv.status == 404 &&
              rPriv.headers.get("cache-control") == "no-store" &&
              rBadHash.status == 404 &&
              rBadHash.headers.get("cache-control") == "no-store" &&
              rWrongPath.status == 404 &&
              rWrongPath.headers.get("cache-control") == "no-store" &&
              blobGetCalls == 0;

            // 4. Authorized largeShared part serves full 200, Range 206, and conditional 304 with immutable + part.type, cancelling 404 body.
            const cancelBefore = foundCancelled;
            const rShared = await respond(serveAsset, new Request(`${APP}${sharedPath}`), p);
            const rRange = await respond(serveAsset, new Request(`${APP}${sharedPath}`, { headers: { Range: "bytes=0-3" } }), p);
            const rShared304 = await respond(
              serveAsset,
              new Request(`${APP}${sharedPath}`, { headers: { "If-None-Match": `"${sharedHash}"` } }),
              p
            );
            const sharedOk =
              rShared.status == 200 &&
              (await rShared.text()) == "0123456789shared-engine" &&
              rShared.headers.get("content-type") == "application/wasm" &&
              rShared.headers.get("cache-control") == "public, max-age=31536000, immutable" &&
              rShared.headers.get("access-control-allow-origin") == "*" &&
              rShared.headers.get("cross-origin-resource-policy") == "cross-origin" &&
              rShared.headers.get("x-content-type-options") == "nosniff" &&
              rRange.status == 206 &&
              (await rRange.text()) == "0123" &&
              rShared304.status == 304 &&
              rShared304.headers.get("cache-control") == "public, max-age=31536000, immutable" &&
              foundCancelled == cancelBefore + 3;

            // 5. Listed largeShared whose blob is missing (404) or unsatisfiable Range (416) falls back to no-store 404.
            const rMissingBlob = await respond(serveAsset, new Request(`${APP}${missingPath}`), p);
            const rBadRange = await respond(serveAsset, new Request(`${APP}${sharedPath}`, { headers: { Range: "bytes=999-1000" } }), p);
            // Platform without blobs() safely returns 404 no-store.
            const pNoBlobs = { assets: p.assets } as unknown as Platform;
            const rNoBlobs = await respond(serveAsset, new Request(`${APP}${sharedPath}`), pNoBlobs);
            const fallbackOk =
              rMissingBlob.status == 404 &&
              rMissingBlob.headers.get("cache-control") == "no-store" &&
              rBadRange.status == 404 &&
              rBadRange.headers.get("cache-control") == "no-store" &&
              rNoBlobs.status == 404 &&
              rNoBlobs.headers.get("cache-control") == "no-store";

            ok(
              staticHitOk && plain404Ok && isolationOk && sharedOk && fallbackOk,
              `serveAsset failed: hit=${staticHitOk} p404=${plain404Ok} iso=${isolationOk} sh=${sharedOk} fb=${fallbackOk}`
            );
          }
        } finally {
          console.error = savedErr;
          useAssets(prior);
        }
      },
    },
  ],
  check: (_plan, trace) => {
    const c = trace.find((o) => o.checkpoint == "check")?.value as { ok: boolean; detail: string } | undefined;
    if (!c) return violation("server.pages-assets.law", "check", "missing check observation");
    return c.ok ? pass : violation("server.pages-assets.law", "check", c.detail, { actual: c, expected: { ok: true } });
  },
  calibrations: [
    {
      name: "catches-private-blob-hash-leak",
      law: "server.pages-assets.law",
      history: "serve-asset-and-private-blob-isolation",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "check" ? { ...o, value: { ok: false, detail: "private blob served" } } : o)),
    },
  ],
  determinism: true,
});
