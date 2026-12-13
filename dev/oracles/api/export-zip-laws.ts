// Effect 4 Oracles for Offline ZIP Export (`shared/zip.ts` and `server/documents/export-zip.ts`).
// Failure modes guarded: corrupting/losing a person's files or binary blobs on export, showing a private document or
// editor-only version history to an unauthorized reader, or leaving broken `/erga/` / intra-doc links offline.
//
// Survivors: none observed in 8 hand-planted faults across shared/zip.ts, server/documents/export-zip.ts,
// server/documents/routes.ts, and client/inline/offline-sw.ts (automated gaps.ts slot blocked behind a 5h+
// edits.oracle.test.ts run on this machine during this branch).

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import { HOME_OWNER } from "../../../document/model/names.ts";
import { folderSlug } from "../../../server/documents/export-zip.ts";
import { sha256Hex } from "../../../shared/bytes.ts";
import { crc32, streamZip } from "../../../shared/zip.ts";
import { MANIFEST, mint, person, ROOT, server, signedOut } from "../../../tests/helpers/app.ts";
import { collectZip, unzipEntries } from "../../../tests/helpers/zip.ts";
import { defineOracle, differs, type OracleTarget, pass } from "../index.ts";
import { disposeServer } from "./fixtures.ts";

// ============================================================================
// Oracle 1: ZIP Archive Round-Trip, Streaming Data Descriptors, and Lifecycle
// ============================================================================

const ZipFileSchema = Schema.Struct({
  name: Schema.Literals(["doc/index.html", "doc/a/b/c.css", "doc/notes/résumé.txt", "doc/log-12:00.txt", "doc/empty.dat"]),
  kind: Schema.Literals(["text", "binary", "empty", "stream", "lazy"]),
  seed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(255)),
});
const ZipPlanSchema = Schema.Struct({
  files: Schema.Array(ZipFileSchema).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  edge: Schema.Literals(["none", "bad_path", "cancel", "zero_chunk", "lazy_cancel"]),
});
type ZipPlan = typeof ZipPlanSchema.Type;

function payloadFor(f: typeof ZipFileSchema.Type): Uint8Array {
  if (f.kind == "empty") return new Uint8Array();
  if (f.kind == "text") return new TextEncoder().encode(`héllo-${f.seed}-${f.name}`);
  return new Uint8Array([f.seed, (f.seed * 7) & 255, (f.seed ^ 0x5a) & 255, 0, 255]);
}

const ZIP_LAW = "zip-roundtrip-and-integrity";
const ZIP_STATES = [
  "sync-roundtrip",
  "stream-roundtrip",
  "lazy-roundtrip",
  "empty-file",
  "utf8-name",
  "bad-path",
  "stream-cancel",
  "zero-chunk",
  "lazy-cancel",
];

function modelZip(plan: ZipPlan) {
  const unique = new Map<string, number[]>();
  for (const f of plan.files) unique.set(f.name, [...payloadFor(f)]);
  return {
    entries: Object.fromEntries([...unique.entries()].sort(([a], [b]) => a.localeCompare(b))),
    crcKnown: 0xcbf43926,
    crcEmpty: 0,
    unzipOk: true,
    edgeHandled: true,
  };
}

const realZipTarget: OracleTarget<ZipPlan> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const dedup = new Map<string, typeof ZipFileSchema.Type>();
    for (const f of plan.files) dedup.set(f.name, f);
    const list = [...dedup.values()].sort((a, b) => a.name.localeCompare(b.name));

    const makeStream = (bytes: Uint8Array, withZeroChunk: boolean) =>
      new ReadableStream<Uint8Array>({
        start(c) {
          if (withZeroChunk) c.enqueue(new Uint8Array(0));
          if (bytes.length > 2) {
            c.enqueue(bytes.subarray(0, 2));
            if (withZeroChunk) c.enqueue(new Uint8Array(0));
            c.enqueue(bytes.subarray(2));
          } else if (bytes.length) c.enqueue(bytes);
          c.close();
        },
      });

    const archive = await collectZip(
      list.map((f) => {
        const bytes = payloadFor(f);
        if (f.kind == "stream" || plan.edge == "zero_chunk") return { name: f.name, data: makeStream(bytes, plan.edge == "zero_chunk") };
        if (f.kind == "lazy") return { name: f.name, data: async () => bytes };
        if (f.kind == "text") return { name: f.name, data: new TextDecoder().decode(bytes) };
        return { name: f.name, data: bytes };
      }),
      new Date("2026-06-15T12:30:04Z")
    );

    const extracted = unzipEntries(archive);
    const entries = Object.fromEntries([...extracted.entries()].map(([k, v]) => [k, [...v]]));

    // Run real system `unzip -t` to verify PKZIP 2.0 interoperability across UTF-8, empty, and streamed archives.
    let unzipOk = true;
    if (plan.edge == "none" || plan.edge == "zero_chunk") {
      const dir = mkdtempSync(join(tmpdir(), "erga-zip-oracle-"));
      try {
        const path = join(dir, "check.zip");
        writeFileSync(path, archive);
        unzipOk = Bun.spawnSync(["unzip", "-t", path], { stdout: "pipe", stderr: "pipe" }).exitCode == 0;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    let edgeHandled = plan.edge == "none" || plan.edge == "zero_chunk";
    if (plan.edge == "bad_path") {
      let rejected = 0;
      for (const bad of ["../escape.txt", "/abs.txt", "a\\b.txt", "a//b.txt", "C:drive.txt", "a\0b.txt"]) {
        try {
          streamZip([{ name: bad, data: "x" }]);
        } catch {
          rejected++;
        }
      }
      edgeHandled = rejected == 6;
    } else if (plan.edge == "cancel") {
      let cancelled = false;
      const src = new ReadableStream<Uint8Array>({
        pull(c) {
          c.enqueue(new Uint8Array([1, 2, 3, 4]));
        },
        cancel() {
          cancelled = true;
        },
      });
      const reader = streamZip([{ name: "doc/big.bin", data: src }]).getReader();
      await reader.read(); // local header
      await reader.read(); // first payload chunk
      await reader.cancel("client disconnected");
      edgeHandled = cancelled;
    } else if (plan.edge == "lazy_cancel") {
      let resolveFactory!: (s: ReadableStream<Uint8Array>) => void;
      let innerCancelled = false;
      const inner = new ReadableStream<Uint8Array>({
        pull(c) {
          c.enqueue(new Uint8Array([9, 8, 7]));
        },
        cancel() {
          innerCancelled = true;
        },
      });
      const reader = streamZip([
        {
          name: "doc/lazy.bin",
          data: () => new Promise<ReadableStream<Uint8Array>>((r) => (resolveFactory = r)),
        },
      ]).getReader();
      const pendingRead = reader.read();
      await Promise.resolve();
      const pendingCancel = reader.cancel("aborted mid-fetch");
      resolveFactory(inner);
      await pendingCancel;
      await pendingRead.catch(() => {});
      edgeHandled = innerCancelled;
    }

    observe("zip", {
      entries,
      crcKnown: crc32(new TextEncoder().encode("123456789")),
      crcEmpty: crc32(new Uint8Array()),
      unzipOk,
      edgeHandled,
    });
  },
};

defineOracle<ZipPlan, ZipPlan, ReturnType<typeof modelZip>>({
  id: "api.zip-roundtrip",
  owns: ["shared/zip.ts"],
  law: {
    id: ZIP_LAW,
    statement:
      "Every file archived with streamZip round-trips byte-for-byte with verified IEEE 802.3 CRC-32 and PKZIP compatibility (`unzip -t`) across UTF-8 names, nested paths, non-drive colons, empty files, lazy factories, zero-length chunks, and streamed blobs; consumer cancellation aborts both active and in-flight lazy entry streams, and unsafe paths are rejected up front.",
    authority: "shared/zip.ts (crc32, streamZip)",
  },
  arbitrary: Arbitrary.schema(ZipPlanSchema),
  histories: {
    fixedSeeds: [7],
    runs: 14,
    fixed: [
      {
        name: "sync-utf8-empty-unzip",
        enters: ["sync-roundtrip", "utf8-name", "empty-file"],
        history: {
          files: [
            { name: "doc/empty.dat", kind: "empty", seed: 0 },
            { name: "doc/notes/résumé.txt", kind: "text", seed: 11 },
            { name: "doc/log-12:00.txt", kind: "text", seed: 3 },
          ],
          edge: "none",
        },
      },
      {
        name: "stream-lazy-zero-chunk",
        enters: ["stream-roundtrip", "lazy-roundtrip", "zero-chunk"],
        history: {
          files: [
            { name: "doc/index.html", kind: "lazy", seed: 5 },
            { name: "doc/a/b/c.css", kind: "stream", seed: 42 },
          ],
          edge: "zero_chunk",
        },
      },
      {
        name: "bad-path-rejected",
        enters: ["bad-path"],
        history: { files: [{ name: "doc/index.html", kind: "text", seed: 1 }], edge: "bad_path" },
      },
      {
        name: "stream-cancel-propagates",
        enters: ["stream-cancel"],
        history: { files: [{ name: "doc/a/b/c.css", kind: "stream", seed: 3 }], edge: "cancel" },
      },
      {
        name: "lazy-cancel-aborts-resolved-stream",
        enters: ["lazy-cancel"],
        history: { files: [{ name: "doc/index.html", kind: "lazy", seed: 4 }], edge: "lazy_cancel" },
      },
    ],
  },
  states: ZIP_STATES,
  model: modelZip,
  reached: (plan) => {
    const s = new Set<string>();
    if (plan.files.some((f) => f.kind == "stream") || plan.edge == "zero_chunk") s.add("stream-roundtrip");
    else s.add("sync-roundtrip");
    if (plan.files.some((f) => f.kind == "lazy")) s.add("lazy-roundtrip");
    if (plan.files.some((f) => f.kind == "empty")) s.add("empty-file");
    if (plan.files.some((f) => /[^\x00-\x7f]/.test(f.name))) s.add("utf8-name");
    if (plan.edge == "bad_path") s.add("bad-path");
    if (plan.edge == "cancel") s.add("stream-cancel");
    if (plan.edge == "zero_chunk") s.add("zero-chunk");
    if (plan.edge == "lazy_cancel") s.add("lazy-cancel");
    return s;
  },
  targets: [realZipTarget],
  check: (_plan, trace, expected) => differs(ZIP_LAW, "zip", trace.find((o) => o.checkpoint == "zip")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-corrupted-entry-bytes",
      law: ZIP_LAW,
      history: "sync-utf8-empty-unzip",
      corrupt: (t) =>
        t.map((o) => {
          if (o.checkpoint != "zip") return o;
          const v = o.value as ReturnType<typeof modelZip>;
          return { ...o, value: { ...v, entries: { ...v.entries, "doc/notes/résumé.txt": [0] } } };
        }),
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Export ZIP Access Control, Offline Rewriting, and Privacy
// ============================================================================

const ExportCaseSchema = Schema.Struct({
  caller: Schema.Literals([
    "owner",
    "viewer",
    "stranger",
    "signed_out",
    "signed_out_link",
    "signed_out_home",
    "doc_token_same",
    "doc_token_other",
    "missing",
    "post",
    "head",
  ]),
  nested: Schema.Boolean,
  usesLlm: Schema.Boolean,
  usesErga: Schema.Boolean,
  usesModule: Schema.Boolean,
  collide: Schema.Boolean,
  slugInput: Schema.Literals(["Field Guide!", "///", "my-site"]),
});
type ExportCase = typeof ExportCaseSchema.Type;

const SLUG_MODEL: Record<ExportCase["slugInput"], string> = {
  "Field Guide!": "field-guide",
  "///": "document",
  "my-site": "my-site",
};

const EXPORT_LAW = "export-zip-access-privacy-offline";
const EXPORT_STATES = [
  "owner-200",
  "viewer-200",
  "head-200",
  "missing-404",
  "stranger-403",
  "signed-out-401",
  "signed-out-link-200",
  "signed-out-home-200",
  "doc-token-same-200",
  "doc-token-other-403",
  "method-405",
  "nested-depth-rewrite",
  "stub-injected",
  "module-readme",
  "user-collision",
];

function expectedStatus(caller: ExportCase["caller"]): number {
  if (caller == "post") return 405;
  if (caller == "missing") return 404;
  if (caller == "signed_out") return 401;
  if (caller == "stranger" || caller == "doc_token_other") return 403;
  return 200;
}

function modelExport(c: ExportCase) {
  const status = expectedStatus(c.caller);
  const okBody = status == 200 && c.caller != "head";
  return {
    status,
    headersOk: true,
    slug: SLUG_MODEL[c.slugInput],
    hasEntries: okBody,
    noRootErgaLeft: okBody,
    linkRewritten: okBody,
    stubPath: okBody && (c.usesLlm || c.usesErga) ? (c.collide ? "erga/erga-offline-2.js" : "erga/offline.js") : null,
    hasReadme: okBody ? c.usesModule || c.collide : false,
    userOwnedPreserved: okBody,
    noVersionHistory: okBody,
    blobExact: okBody,
  };
}

const EXPORT_FONT = new Uint8Array([0x77, 0x4f, 0x46, 0x32]);
const EXPORT_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
const EXPORT_WASM_SHA = await sha256Hex(EXPORT_WASM);

const EXPORT_SHARED_MANIFEST = {
  ...MANIFEST,
  files: { ...MANIFEST.files, "steps.js": "/_erga/steps-o.js" },
  deps: { ...MANIFEST.deps, "steps.js": ["/_erga/steps-chunk-1.js"] },
  shared: {
    "erga.css": { size: 55, type: "text/css; charset=utf-8", about: "look", sha256: "a".repeat(64) },
    "fonts/literata.woff2": {
      size: 4,
      type: "font/woff2",
      about: "",
      sha256: "b".repeat(64),
      at: `/_erga/shared/${"b".repeat(64)}/literata.woff2`,
    },
    "typst/engine.js": { size: 22, type: "text/javascript; charset=utf-8", about: "typst", sha256: "c".repeat(64) },
    "typst/renderer.wasm": {
      size: EXPORT_WASM.length,
      type: "application/wasm",
      about: "",
      sha256: EXPORT_WASM_SHA,
      at: `/_erga/shared/${EXPORT_WASM_SHA}/renderer.wasm`,
    },
    "steps.js": { size: 42, type: "text/javascript; charset=utf-8", about: "steps", library: "steps.js" },
  },
};

const EXPORT_ASSETS: Record<string, string | Uint8Array> = {
  "/erga/erga.css": `@font-face{src:url(fonts/literata.woff2)}body{margin:0}`,
  [`/_erga/shared/${"b".repeat(64)}/literata.woff2`]: EXPORT_FONT,
  "/erga/typst/engine.js": `export const typst = 1;`,
  // Note: typst/renderer.wasm is intentionally NOT in assets so loadSharedPart exercises platform.blobs() fallback!
  "/_erga/steps-o.js": `import { h } from "/_erga/steps-chunk-1.js"; export const steps = h;`,
  "/_erga/steps-chunk-1.js": `export const h = 1;`,
};

const realExportTarget: OracleTarget<ExportCase> = {
  name: "real",
  kind: "real",
  async drive(c, observe) {
    const s = server({ manifest: EXPORT_SHARED_MANIFEST, assets: EXPORT_ASSETS });
    try {
      await s.blobs.put(EXPORT_WASM_SHA, EXPORT_WASM, EXPORT_WASM.length);

      const admin = await person(s, "tester");
      const ada = await person(s, "ada");
      const bob = await person(s, "bob");
      const eve = await person(s, "eve");
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]);
      const pagePath = c.nested ? "sub/page.html" : "index.html";
      const pageScript = [c.usesErga ? `console.log(window.erga.url("about"));` : "", c.usesLlm ? `window.ergaLLM.status();` : ""]
        .filter(Boolean)
        .join("");
      const modTag = c.usesModule
        ? `<script type="module" src="/erga/steps.js"></script><script type="module" src="/erga/text.js"></script><script type="module" src="/erga/typst/engine.js"></script>`
        : "";
      const indexHtml = `<!doctype html><html><head><link rel="stylesheet" href="/erga/erga.css"><style>body{background:url(https://example.com/bg.png),url(/erga/fonts/literata.woff2)}</style>${modTag}</head><body><a href="about">About</a><img src="pic.png">${pageScript ? `<script>${pageScript}</script>` : ""}</body></html>`;
      const files: Record<string, unknown> = {
        "index.html": indexHtml,
        "about.html": `<!doctype html><html><head><link rel="stylesheet" href="/erga/erga.css"></head><body><h1>About</h1></body></html>`,
        "pic.png": { base64: Buffer.from(png).toString("base64") },
        "log-12:00.txt": "colon filename",
        "extra.css": `body{background:url(/erga/fonts/literata.woff2)}`,
        "extra.js": `import "/erga/steps.js";`,
        "card.svg": `<svg><image href="/erga/erga.css"/></svg>`,
      };
      if (c.nested) {
        files[pagePath] =
          `<!doctype html><html><head><link rel="stylesheet" href="/erga/erga.css"></head><body><a href="../about">Back</a></body></html>`;
      }
      if (c.collide) {
        files["erga/offline.js"] = "// user-owned offline.js";
        files["erga/erga-offline.js"] = "// user-owned erga-offline.js";
        files["erga/erga.css"] = "/* user-owned erga.css */";
        files["README.txt"] = "user-owned readme";
      }

      let id: string;
      let slug: string;
      if (c.caller == "signed_out_home") {
        const home = (await s.dir.add({ id: "home0001", owner: HOME_OWNER, title: "Home", slug: "home", created: 1000 })).doc;
        const rawFiles: Record<string, string | Uint8Array> = { "100%.txt": "literal percent filename" };
        for (const [k, v] of Object.entries(files)) rawFiles[k] = typeof v == "string" ? v : png;
        await s.platform.docs.create(home, rawFiles, "index.html", { expires: null });
        id = home.id;
        slug = home.slug;
      } else {
        const created = await ada.tool<{ id: string; address: string }>("create_document", { title: "Guide", files });
        id = created.result!.id;
        slug = created.result!.address.split("/").pop()!;
        const docRow = (await s.dir.get(id))!;
        await s.platform.docs.write(docRow, { "100%.txt": "literal percent filename" }, []);
        // Cut a second real version on the doc so version history exists and must never leak into the ZIP.
        await ada.tool("write", { document: id, files: { "about.html": `${files["about.html"]}<!-- v2 -->` } });
        await ada.share(id, "bob", "viewer");
      }

      let res: Response;
      if (c.caller == "owner") res = await ada.get(`/d/${id}/export.zip`);
      else if (c.caller == "viewer") res = await bob.get(`/d/${id}/export.zip`);
      else if (c.caller == "head") res = await bob.get(`/d/${id}/export.zip`, { method: "HEAD" });
      else if (c.caller == "missing") res = await ada.get(`/d/no000001/export.zip`);
      else if (c.caller == "stranger") res = await eve.get(`/d/${id}/export.zip`);
      else if (c.caller == "signed_out") res = await s.fetch(`/d/${id}/export.zip`, { headers: signedOut() });
      else if (c.caller == "signed_out_home") res = await s.fetch(`/d/${id}/export.zip`, { headers: signedOut() });
      else if (c.caller == "post") res = await ada.get(`/d/${id}/export.zip`, { method: "POST", headers: { origin: ROOT } });
      else if (c.caller == "signed_out_link") {
        await admin.tool("set_setting", { key: "public_sharing", value: true });
        await admin.tool("set_setting", { key: "signed_out_links", value: true });
        const sh = await ada.tool<{ link: string }>("share_document", { document: id, login: "/s", role: "viewer" });
        const tok = sh.result!.link.split("#")[1];
        const open = await s.fetch("/s/", { method: "POST", headers: { ...signedOut(), origin: ROOT }, body: tok });
        const ck = open.headers
          .getSetCookie()
          .map((x) => x.split(";")[0])
          .join("; ");
        res = await s.fetch(`/d/${id}/export.zip`, { headers: { Cookie: `erga_signed_out=1; ${ck}` } });
      } else {
        const other = (await ada.tool<{ id: string }>("create_document", { title: "Other" })).result!.id;
        const { token } = await mint(s, ada.cookie, { label: "d", scope: "document", doc: id });
        const targetId = c.caller == "doc_token_same" ? id : other;
        res = await s.fetch(`/d/${targetId}/export.zip`, { headers: { ...signedOut(), authorization: `Bearer ${token}` } });
      }

      const expectedDisp = `attachment; filename="${slug}.zip"`;
      const headersOk =
        c.caller == "post"
          ? res.headers.get("allow") == "GET, HEAD" && res.headers.get("cache-control") == "private, no-store"
          : res.status == 200
            ? res.headers.get("content-type") == "application/zip" &&
              res.headers.get("content-disposition") == expectedDisp &&
              res.headers.get("cache-control") == "private, no-store" &&
              (c.caller != "head" || (await res.clone().arrayBuffer()).byteLength == 0)
            : res.headers.get("cache-control") == "private, no-store";

      const cleanSlug = folderSlug(c.slugInput);
      if (res.status != 200 || c.caller == "head") {
        observe("export", {
          status: res.status,
          headersOk,
          slug: cleanSlug,
          hasEntries: false,
          noRootErgaLeft: false,
          linkRewritten: false,
          stubPath: null,
          hasReadme: false,
          userOwnedPreserved: false,
          noVersionHistory: false,
          blobExact: false,
        });
        return;
      }

      const entries = unzipEntries(new Uint8Array(await res.arrayBuffer()));
      const dec = (name: string) => new TextDecoder().decode(entries.get(`${slug}/${name}`)!);
      const idx = dec("index.html");
      const sub = c.nested ? dec(pagePath) : "";
      const extraCss = dec("extra.css");
      const extraJs = dec("extra.js");
      const cardSvg = dec("card.svg");

      const hasEntries =
        entries.has(`${slug}/index.html`) &&
        entries.has(`${slug}/about.html`) &&
        entries.has(`${slug}/pic.png`) &&
        dec("100%.txt") == "literal percent filename" &&
        dec("log-12:00.txt") == "colon filename" &&
        entries.has(`${slug}/erga/erga.css`) &&
        entries.has(`${slug}/erga/fonts/literata.woff2`) &&
        entries.has(`${slug}/erga/steps.js`) &&
        entries.has(`${slug}/erga/steps-chunk-1.js`) &&
        dec("erga/steps.js").includes("./steps-chunk-1.js") &&
        (!c.usesModule ||
          (entries.has(`${slug}/erga/text.js`) &&
            entries.has(`${slug}/erga/typst/engine.js`) &&
            entries.has(`${slug}/erga/typst/renderer.wasm`) &&
            JSON.stringify([...entries.get(`${slug}/erga/typst/renderer.wasm`)!]) == JSON.stringify([...EXPORT_WASM])));

      const noRootErgaLeft =
        !idx.includes('"/erga/') &&
        idx.includes("url(./erga/fonts/literata.woff2)") &&
        extraCss.includes("./erga/fonts/literata.woff2") &&
        extraJs.includes("./erga/steps.js") &&
        cardSvg.includes("./erga/erga.css") &&
        (!c.nested || (sub.includes('href="../erga/erga.css"') && !sub.includes('"/erga/')));

      const linkRewritten = idx.includes('href="about.html"') && (!c.nested || sub.includes('href="../about.html"'));
      const blobExact = JSON.stringify([...entries.get(`${slug}/pic.png`)!]) == JSON.stringify([...png]);
      const noVersionHistory = ![...entries.keys()].some((k) => /comment|version|history/i.test(k));
      const userOwnedPreserved =
        !c.collide ||
        (dec("erga/offline.js") == "// user-owned offline.js" &&
          dec("erga/erga-offline.js") == "// user-owned erga-offline.js" &&
          dec("erga/erga.css") == "/* user-owned erga.css */" &&
          dec("README.txt") == "user-owned readme");
      const stubPath = entries.has(`${slug}/erga/erga-offline-2.js`)
        ? "erga/erga-offline-2.js"
        : !c.collide && entries.has(`${slug}/erga/offline.js`)
          ? "erga/offline.js"
          : null;

      observe("export", {
        status: res.status,
        headersOk,
        slug: cleanSlug,
        hasEntries,
        noRootErgaLeft,
        linkRewritten,
        stubPath,
        hasReadme: entries.has(`${slug}/README.txt`),
        userOwnedPreserved,
        noVersionHistory,
        blobExact,
      });
    } finally {
      await disposeServer(s);
    }
  },
};

defineOracle<ExportCase, ExportCase, ReturnType<typeof modelExport>>({
  id: "api.export-zip-access",
  owns: ["server/documents/export-zip.ts"],
  law: {
    id: EXPORT_LAW,
    statement:
      "GET|HEAD /d/<id>/export.zip enforces document read permissions (owner, viewer, signed-out /_home, signed-out share link, document token on its own doc; refuses strangers, signed-out private, cross-doc tokens, missing docs, and non-GET/HEAD), preserves literal filenames including % and non-drive :, streams all files and blobs with vendored /erga/ assets (including library chunks, text.js, and blob-stored engines) rewritten by depth, resolves intra-document links to .html, injects the offline stub at an unused name without overwriting user-owned files, and exports only snap.files (never version history).",
    authority: "server/documents/export-zip.ts (serveExportZip, collectSharedParts, rewriteOfflineHtml); server/documents/routes.ts",
  },
  arbitrary: Arbitrary.schema(ExportCaseSchema),
  histories: {
    fixedSeeds: [13],
    runs: 12,
    fixed: [
      {
        name: "owner-nested-stub-module-blob",
        enters: ["owner-200", "nested-depth-rewrite", "stub-injected", "module-readme"],
        history: {
          caller: "owner",
          nested: true,
          usesLlm: true,
          usesErga: true,
          usesModule: true,
          collide: false,
          slugInput: "Field Guide!",
        },
      },
      {
        name: "owner-user-collision",
        enters: ["owner-200", "stub-injected", "user-collision"],
        history: {
          caller: "owner",
          nested: false,
          usesLlm: true,
          usesErga: false,
          usesModule: true,
          collide: true,
          slugInput: "my-site",
        },
      },
      {
        name: "viewer-plain",
        enters: ["viewer-200"],
        history: {
          caller: "viewer",
          nested: false,
          usesLlm: false,
          usesErga: false,
          usesModule: false,
          collide: false,
          slugInput: "my-site",
        },
      },
      {
        name: "viewer-head",
        enters: ["head-200"],
        history: {
          caller: "head",
          nested: false,
          usesLlm: false,
          usesErga: false,
          usesModule: false,
          collide: false,
          slugInput: "my-site",
        },
      },
      {
        name: "missing-doc-404",
        enters: ["missing-404"],
        history: {
          caller: "missing",
          nested: false,
          usesLlm: false,
          usesErga: false,
          usesModule: false,
          collide: false,
          slugInput: "my-site",
        },
      },
      {
        name: "stranger-refused",
        enters: ["stranger-403"],
        history: {
          caller: "stranger",
          nested: false,
          usesLlm: false,
          usesErga: false,
          usesModule: false,
          collide: false,
          slugInput: "///",
        },
      },
      {
        name: "signed-out-refused",
        enters: ["signed-out-401"],
        history: {
          caller: "signed_out",
          nested: false,
          usesLlm: false,
          usesErga: false,
          usesModule: false,
          collide: false,
          slugInput: "my-site",
        },
      },
      {
        name: "signed-out-home",
        enters: ["signed-out-home-200"],
        history: {
          caller: "signed_out_home",
          nested: false,
          usesLlm: false,
          usesErga: false,
          usesModule: false,
          collide: false,
          slugInput: "my-site",
        },
      },
      {
        name: "signed-out-share-link",
        enters: ["signed-out-link-200"],
        history: {
          caller: "signed_out_link",
          nested: false,
          usesLlm: false,
          usesErga: false,
          usesModule: false,
          collide: false,
          slugInput: "my-site",
        },
      },
      {
        name: "doc-token-same",
        enters: ["doc-token-same-200"],
        history: {
          caller: "doc_token_same",
          nested: false,
          usesLlm: false,
          usesErga: false,
          usesModule: false,
          collide: false,
          slugInput: "my-site",
        },
      },
      {
        name: "doc-token-other",
        enters: ["doc-token-other-403"],
        history: {
          caller: "doc_token_other",
          nested: false,
          usesLlm: false,
          usesErga: false,
          usesModule: false,
          collide: false,
          slugInput: "my-site",
        },
      },
      {
        name: "method-not-allowed",
        enters: ["method-405"],
        history: {
          caller: "post",
          nested: false,
          usesLlm: false,
          usesErga: false,
          usesModule: false,
          collide: false,
          slugInput: "my-site",
        },
      },
    ],
  },
  states: EXPORT_STATES,
  model: modelExport,
  reached: (c) => {
    const s = new Set<string>();
    const map: Record<ExportCase["caller"], string> = {
      owner: "owner-200",
      viewer: "viewer-200",
      head: "head-200",
      missing: "missing-404",
      stranger: "stranger-403",
      signed_out: "signed-out-401",
      signed_out_link: "signed-out-link-200",
      signed_out_home: "signed-out-home-200",
      doc_token_same: "doc-token-same-200",
      doc_token_other: "doc-token-other-403",
      post: "method-405",
    };
    s.add(map[c.caller]);
    if (expectedStatus(c.caller) == 200 && c.caller != "head") {
      if (c.nested) s.add("nested-depth-rewrite");
      if (c.usesLlm || c.usesErga) s.add("stub-injected");
      if (c.usesModule) s.add("module-readme");
      if (c.collide) s.add("user-collision");
    }
    return s;
  },
  targets: [realExportTarget],
  check: (_c, trace, expected) => differs(EXPORT_LAW, "export", trace.find((o) => o.checkpoint == "export")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-stranger-allowed",
      law: EXPORT_LAW,
      history: "stranger-refused",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "export" ? { ...o, value: { ...(o.value as ReturnType<typeof modelExport>), status: 200 } } : o)),
    },
    {
      name: "catches-leaked-history",
      law: EXPORT_LAW,
      history: "viewer-plain",
      corrupt: (t) =>
        t.map((o) =>
          o.checkpoint == "export" ? { ...o, value: { ...(o.value as ReturnType<typeof modelExport>), noVersionHistory: false } } : o
        ),
    },
  ],
  determinism: false,
});
