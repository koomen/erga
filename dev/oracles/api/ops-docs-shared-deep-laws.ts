// Deep behavioral & adversarial oracle for server/operations/shared.ts.
// Survivors (faults planted by hand that change no answer): in lsShared, `/^\/+$/` as `/^\/$/` (the replace after it
// takes every slash from a path of slashes), and a folder's last slash left on (cleanFilePath takes it); in kindOf,
// the file's address asked before the library (no part is both: a library has no sha-256, and a file's address is
// named by one, shared/assets.ts); in copyShared, findDocument with the caller's open document though to_document is
// named (the open one is taken only when no document is named).
import * as Effect from "effect/Effect";
import type { FileData } from "../../../document/life/document.ts";
import { OperationError, type Caller } from "../../../server/operations/operation.ts";
import { copyShared, grepShared, lsShared, readShared, sharedTool } from "../../../server/operations/shared.ts";
import { useAssets } from "../../../server/pages/assets.ts";
import type { Platform } from "../../../server/platform.ts";
import { defineOracle, differs, pass, type Verdict } from "../index.ts";

async function expectOpErr(fn: () => Promise<unknown>, status: number, needle?: string): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch (e) {
    return e instanceof OperationError && e.status === status && (!needle || e.message.includes(needle));
  }
}

/** A caller who owns one document (/ada/notes, id doc1), on a platform whose documents hold `paths` and answer a write with `writeResult`. */
function makeDocCaller(o: {
  origin?: string;
  here?: string;
  paths: string[];
  writeResult: { written: string[]; refused: { path: string; why: string }[] };
  onWrite: (files: Record<string, FileData>) => void;
}): Caller {
  const doc = { id: "doc1", owner: "ada", slug: "notes", title: "Notes", scratch: false, titleSet: false, expires: null };
  const dir = {
    openAs: async (_who: unknown, _kind: string, ref: string) =>
      ref === doc.id || ref === doc.slug ? { doc, role: "owner", shares: true } : null,
  };
  const platform = {
    directory: dir,
    docs: {
      paths: async () => o.paths,
      write: async (_d: unknown, files: Record<string, FileData>) => {
        o.onWrite(files);
        return o.writeResult;
      },
    },
  } as unknown as Platform;
  return {
    dir: dir as unknown as Caller["dir"],
    who: { login: "ada" },
    ...(o.origin !== undefined ? (o.origin ? { origin: o.origin } : {}) : { origin: "https://erga.example" }),
    ...(o.here ? { here: o.here } : {}),
    platform,
  };
}

// ================================================================ 2. Shared Parts Operations (server/operations/shared.ts)

type SharedDeepCase = "ls-and-read" | "grep-and-tool" | "copy-blobs-and-dirs" | "proto-key-rejection";

defineOracle<SharedDeepCase>({
  id: "api.ops.shared-deep",
  owns: ["server/operations/shared.ts"],
  law: {
    id: "API-SHARED-DEEP-01",
    statement:
      "lsShared, readShared, grepShared, copyShared, and sharedTool uphold directory/glob filtering (a folder is its whole name; braces are a glob), byte/match caps, blob deduplication, read-only guards, name as replaced only the files that were there, and reject Object.prototype keys as 404 without asset fetches.",
    authority: "server/operations/shared.ts",
  },
  histories: {
    enumerated: [
      { name: "ls-and-read", history: "ls-and-read" },
      { name: "grep-and-tool", history: "grep-and-tool" },
      { name: "copy-blobs-and-dirs", history: "copy-blobs-and-dirs" },
      { name: "proto-key-rejection", history: "proto-key-rejection" },
    ],
  },
  states: ["ls-and-read", "grep-and-tool", "copy-blobs-and-dirs", "proto-key-rejection"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (kind, observe) => {
        observe("reach", kind);
        const manifest = {
          version: "test",
          files: {},
          shared: {
            "ui/theme.css": { sha256: "1".repeat(64), size: 40, type: "text/css", about: "Theme styles" },
            "ui/big.txt": { sha256: "2".repeat(64), size: 60_000, type: "text/plain" },
            "ui/extra.txt": { sha256: "3".repeat(64), size: 20, type: "text/plain" },
            "libs/room.js": { sha256: "4".repeat(64), size: 1200, type: "application/javascript", library: true, about: "Room lib" },
            "assets/font.woff2": { sha256: "5".repeat(64), size: 8, type: "font/woff2", at: "/_erga/shared/font.woff2" },
          },
        };
        useAssets(manifest as never);
        let assetFetches = 0;
        let writtenFiles: Record<string, FileData> = {};
        let failAsset = false;
        let blobHit = false;
        const makeSharedCaller = (opts: { origin?: string; here?: string; withBlobs?: boolean } = {}): Caller => {
          const base = makeDocCaller({
            origin: opts.origin,
            here: opts.here,
            paths: ["vendor/old.txt", "ui/theme.css"],
            writeResult: { written: ["ui/theme.css", "assets/font.woff2"], refused: [{ path: "locked.bin", why: "locked" }] },
            onWrite: (f) => {
              writtenFiles = f;
            },
          });
          (base.platform as unknown as Record<string, unknown>).assets = async (req: Request) => {
            assetFetches++;
            if (failAsset) return new Response("nope", { status: 404 });
            const p = new URL(req.url).pathname;
            if (p.endsWith("theme.css")) return new Response("body { color: red; }\n.long-" + "x".repeat(320), { status: 200 });
            if (p.endsWith("big.txt")) return new Response(`${"a".repeat(30)}\n`.repeat(2000), { status: 200 });
            if (p.endsWith("extra.txt")) return new Response("match\n".repeat(120), { status: 200 });
            if (p.endsWith("font.woff2")) return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
            return new Response("not found", { status: 404 });
          };
          (base.platform as unknown as Record<string, unknown>).blobs =
            opts.withBlobs === false
              ? undefined
              : () => ({
                  head: async () => (blobHit ? { size: 8 } : null),
                  put: async () => {},
                  get: async () => null,
                });
          return base;
        };

        try {
          if (kind === "ls-and-read") {
            const c = makeSharedCaller();
            const cNoOrig = makeSharedCaller({ origin: "" });
            const lsRoot = Effect.runSync(lsShared({ path: "./" }, c));
            const lsSlash = Effect.runSync(lsShared({ path: "///" }, cNoOrig));
            const lsUi = Effect.runSync(lsShared({ path: "ui", glob: "*.css" }, c));
            const lsMissing = await expectOpErr(async () => Effect.runSync(lsShared({ path: "nope" }, c)), 404);
            // The start of a folder's name is no folder.
            const lsNameStart = await expectOpErr(async () => Effect.runSync(lsShared({ path: "u" }, c)), 404, "no folder u ");
            // A path with braces is a glob: either name.
            const rBraces = await Effect.runPromise(readShared({ path: "ui/{theme.css,extra.txt}" }, c));
            const rLib = await Effect.runPromise(readShared({ path: "libs/room.js" }, c));
            const rBin = await Effect.runPromise(readShared({ path: "assets/font.woff2" }, c));
            const rTxt = await Effect.runPromise(readShared({ path: "/ui/theme.css", offset: 1, limit: 1 }, c));
            const rGlob = await Effect.runPromise(readShared({ path: "ui/*" }, c));
            const rGlobNone = await expectOpErr(() => Effect.runPromise(readShared({ path: "none/*.md" }, c)), 404);
            const rMissing = await expectOpErr(() => Effect.runPromise(readShared({ path: "nope.txt" }, c)), 404);
            const ok =
              lsRoot.title === "Erga's shared parts" &&
              lsRoot.url === "https://erga.example/erga/shared" &&
              lsSlash.url === undefined &&
              lsRoot.entries.some((e) => e.kind === "library") &&
              lsRoot.entries.some((e) => e.kind === "file") &&
              lsUi.entries.length === 1 &&
              lsUi.entries[0]?.path === "ui/theme.css" &&
              lsMissing &&
              lsNameStart &&
              rBraces[0]?.type === "text" &&
              rBraces[0].text.includes("[ui/theme.css]") &&
              rBraces[0].text.includes("[ui/extra.txt]") &&
              rLib[0]?.type === "text" &&
              rLib[0].text.includes("can't be copied") &&
              rBin[0]?.type === "text" &&
              rBin[0].text.includes("isn't text") &&
              rTxt[0]?.type === "text" &&
              rTxt[0].text.includes("body { color: red; }") &&
              rGlob[0]?.type === "text" &&
              rGlob[0].text.includes("not shown. Read it by its path.") &&
              rGlobNone &&
              rMissing;
            observe("result", { ok });
            return;
          }

          if (kind === "grep-and-tool") {
            const c = makeSharedCaller();
            const badRe = await expectOpErr(() => Effect.runPromise(grepShared({ pattern: "[" }, c)), 400, "bad pattern");
            const lit = await Effect.runPromise(grepShared({ pattern: "{ color", literal: true, ignoreCase: true, glob: "ui/*.css" }, c));
            const longCut = await Effect.runPromise(grepShared({ pattern: "long-" }, c));
            const capped100 = await Effect.runPromise(grepShared({ pattern: "match" }, c));
            const noMatch = await Effect.runPromise(grepShared({ pattern: "zzzz-no-match" }, c));
            const viaRead = await Effect.runPromise(sharedTool("read", { path: "ui/theme.css" }, c));
            const viaGrep = await Effect.runPromise(sharedTool("grep", { pattern: "color" }, c));
            const refusedEdit = await expectOpErr(async () => Effect.runPromise(sharedTool("edit", {}, c)), 403);
            const ok =
              badRe &&
              lit[0]?.type === "text" &&
              lit[0].text.includes("ui/theme.css:1:") &&
              longCut[0]?.type === "text" &&
              longCut[0].text.includes("…") &&
              capped100[0]?.type === "text" &&
              capped100[0].text.includes("[First 100 matches.]") &&
              noMatch[0]?.type === "text" &&
              noMatch[0].text === "No matches." &&
              viaRead.length === 1 &&
              viaGrep.length === 1 &&
              refusedEdit;
            observe("result", { ok });
            return;
          }

          if (kind === "copy-blobs-and-dirs") {
            const c = makeSharedCaller();
            const noDst = await expectOpErr(() => Effect.runPromise(copyShared({ from: "ui/theme.css" }, c)), 400);
            const noSrc = await expectOpErr(() => Effect.runPromise(copyShared({ from: "nope", to_document: "/ada/notes" }, c)), 404);
            // The start of a part's name is no part and no folder.
            const noNameStart = await expectOpErr(
              () => Effect.runPromise(copyShared({ from: "ui/theme", to_document: "/ada/notes" }, c)),
              404
            );
            // Copy with existing blob in store (head hit)
            blobHit = true;
            const rHit = await Effect.runPromise(copyShared({ from: "assets/font.woff2", to: "vendor", to_document: "/ada/notes" }, c));
            const hitFile = writtenFiles["vendor/font.woff2"] as { hash?: string } | undefined;
            // Copy without blob store (raw Uint8Array) + here fallback
            blobHit = false;
            const rRaw = await Effect.runPromise(
              copyShared({ from: "assets/font.woff2", to: "raw.woff2" }, makeSharedCaller({ here: "doc1", withBlobs: false }))
            );
            const rawFile = writtenFiles["raw.woff2"];
            // Copy binary with asset fetch failure -> 404
            failAsset = true;
            const rFail = await expectOpErr(
              () => Effect.runPromise(copyShared({ from: "assets/font.woff2", to: "f.woff2", to_document: "/ada/notes" }, c)),
              404
            );
            failAsset = false;
            // Copy whole folder "." into "." -> excludes library, computes replaced & refused
            const rAll = await Effect.runPromise(copyShared({ from: ".", to: "./", to_document: "/ada/notes" }, c));
            const ok =
              noDst &&
              noSrc &&
              noNameStart &&
              hitFile?.hash === "5".repeat(64) &&
              rHit.from.address === "/erga/shared" &&
              rawFile instanceof Uint8Array &&
              rRaw.written.length > 0 &&
              rFail &&
              !("libs/room.js" in writtenFiles) &&
              rAll.replaced.join() === "ui/theme.css" &&
              (rAll.refused?.some((r) => r.path === "locked.bin") ?? false);
            observe("result", { ok });
            return;
          }

          // proto-key-rejection: Object.prototype keys must throw 404 immediately with ZERO asset fetches!
          const c = makeSharedCaller();
          assetFetches = 0;
          const rCtor = await expectOpErr(() => Effect.runPromise(readShared({ path: "constructor" }, c)), 404);
          const rToStr = await expectOpErr(() => Effect.runPromise(readShared({ path: "toString" }, c)), 404);
          const ok = rCtor && rToStr && assetFetches === 0;
          observe("result", { ok });
        } finally {
          useAssets(null);
        }
      },
    },
  ],
  check: (_s, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("API-SHARED-DEEP-01", "result", res, exp, "shared operations check failed") ?? pass;
  },
  determinism: true,
});
