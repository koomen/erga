// Erga Oracles for Page Runtime room uploads and page edits (`page-runtime/room/`):
//   - page-runtime/room/uploads.ts (`pathFor`, `imageSize`)
//   - page-runtime/room/page-edits.ts (`apiCode`, `warm`, `runPageEdit`)

import { EditorState } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import { apiCode, runPageEdit, warm } from "../../../page-runtime/room/page-edits.ts";
import { imageSize, pathFor } from "../../../page-runtime/room/uploads.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import { flushMicrotasks, saveGlobals, withFakeTimers } from "./room-helpers.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

async function settledOr<T>(p: Promise<T>, fallback: T): Promise<T> {
  let done = false;
  let val = fallback;
  void p.then(
    (v) => {
      done = true;
      val = v;
    },
    () => {
      done = true;
    }
  );
  await flushMicrotasks(24);
  return done ? val : fallback;
}

// ===========================================================================
// ORACLE 1: `uploads.ts` & `page-edits.ts`
// ===========================================================================

const UploadsEditsSchema = Schema.Struct({
  imgName: Schema.Literals(["photo.png", "diagram.svg", "shot.jpg"]),
  docName: Schema.Literals(["report.pdf", "notes.txt"]),
  folder: Schema.Literals(["", "album"]),
  bitmapW: Schema.Literals([120, 640]),
  bitmapH: Schema.Literals([80, 480]),
  svgW: Schema.Literals([300, 0]),
  svgH: Schema.Literals([200, 0]),
  editMode: Schema.Literals([
    "sync-ok",
    "async-promise-ok",
    "thenable-ok",
    "refused",
    "undefined-return",
    "throw-sync",
    "reject-async",
    "timeout-default",
    "timeout-custom",
    "syntax-err",
    "no-default",
    "primitive-default",
    "no-apply",
  ]),
  pageDir: Schema.Literals(["index.html", "docs/guide.html"]),
  hasApiFile: Schema.Boolean,
  tag: Schema.Literals(["v1", "v2"]),
});

type UploadsEditsCase = typeof UploadsEditsSchema.Type;

function makeFile(name: string, type: string, rel?: string): File {
  const f = new File(["data"], name, { type });
  if (rel) Object.defineProperty(f, "rel", { value: rel, configurable: true });
  return f;
}

const SAMPLE_HTML = `<!doctype html><html><head><meta name="erga-api" content="api.js"></head><body><p id="a">old</p></body></html>`;

function expectedEditOutcome(mode: UploadsEditsCase["editMode"], tag: string) {
  switch (mode) {
    case "sync-ok":
    case "async-promise-ok":
    case "thenable-ok":
      return {
        kind: "planned",
        newHtml: `<!doctype html><html><head><meta name="erga-api" content="api.js"></head><body><p id="a">new-${tag}</p></body></html>`,
      };
    case "refused":
      return { kind: "error", prefix: `cannot apply ${tag}` };
    case "undefined-return":
      return { kind: "error", prefix: "The page's edit" };
    case "throw-sync":
      return { kind: "error", prefix: `the page's API failed: boom-${tag}` };
    case "reject-async":
      return { kind: "error", prefix: `the page's API failed: async-boom-${tag}` };
    case "timeout-default":
      return { kind: "error", prefix: "the page's API failed: timed out after 5000 ms" };
    case "timeout-custom":
      return { kind: "error", prefix: "the page's API failed: timed out after 123 ms" };
    case "syntax-err":
      return { kind: "error", prefix: "the page's API module doesn't load:" };
    case "no-default":
    case "primitive-default":
      return { kind: "error", prefix: "the page's API module has no default export: export default { name, edits, apply }" };
    case "no-apply":
      return { kind: "error", prefix: "the page's API module's default export has no apply(html, edit, input)" };
  }
}

function makeApiModuleCode(mode: UploadsEditsCase["editMode"], tag: string, nonce: number): string {
  const comment = `/* ${mode}-${tag}-${nonce} */\n`;
  switch (mode) {
    case "sync-ok":
      return `${comment}export default { apply(html, edit, input) { return [{ op: "replace", el: "#a", html: "<p id=\\"a\\">new-" + input.tag + "</p>" }]; } };`;
    case "async-promise-ok":
      return `${comment}export default { async apply(html, edit, input) { await Promise.resolve(); return [{ op: "replace", el: "#a", html: "<p id=\\"a\\">new-" + input.tag + "</p>" }]; } };`;
    case "thenable-ok":
      return `${comment}export default { apply(html, edit, input) { return { then(resolve) { resolve([{ op: "replace", el: "#a", html: "<p id=\\"a\\">new-" + input.tag + "</p>" }]); } }; } };`;
    case "refused":
      return `${comment}export default { apply(_h, _e, input) { return { refused: "cannot apply " + input.tag }; } };`;
    case "undefined-return":
      return `${comment}export default { apply() { return undefined; } };`;
    case "throw-sync":
      return `${comment}export default { apply(_h, _e, input) { throw new Error("boom-" + input.tag); } };`;
    case "reject-async":
      return `${comment}export default { apply(_h, _e, input) { return Promise.reject(new Error("async-boom-" + input.tag)); } };`;
    case "timeout-default":
    case "timeout-custom":
      return `${comment}export default { apply() { return new Promise(() => {}); } };`;
    case "syntax-err":
      return `${comment}export default {{{ broken syntax`;
    case "no-default":
      return `${comment}export const helper = 1;`;
    case "primitive-default":
      return `${comment}export default 42;`;
    case "no-apply":
      return `${comment}export default { name: "x", apply: "not-a-fn" };`;
  }
}

let moduleNonce = 0;

defineOracle<UploadsEditsCase>({
  id: "page.room-uploads-and-page-edits",
  owns: ["page-runtime/room/uploads.ts", "page-runtime/room/page-edits.ts"],
  law: {
    id: "room-uploads-placement-sizing-and-page-edits",
    statement:
      "pathFor routes image/* into images/ and non-images into files/ while deduplicating against taken; imageSize skips non-images, closes bitmaps, falls back to Image.decode() with guaranteed URL.revokeObjectURL; apiCode resolves <meta name=erga-api>; warm caches module loads cleanly; runPageEdit validates exports, enforces timeouts, JSON-normalizes answers, and returns planned changes or refusal errors.",
    authority: "page-runtime/room/uploads.ts, page-runtime/room/page-edits.ts",
  },
  arbitrary: Arbitrary.schema(UploadsEditsSchema),
  states: [
    "uploads-image-and-file",
    "size-bitmap-closed",
    "size-svg-fallback",
    "size-decode-failed",
    "edit-planned",
    "edit-error",
    "edit-timeout",
    "edit-cached",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "sync-ok-folder-and-svg-sizes",
        enters: ["uploads-image-and-file", "size-bitmap-closed", "size-svg-fallback", "size-decode-failed", "edit-planned", "edit-cached"],
        history: {
          imgName: "photo.png",
          docName: "report.pdf",
          folder: "album",
          bitmapW: 640,
          bitmapH: 480,
          svgW: 300,
          svgH: 200,
          editMode: "sync-ok",
          pageDir: "docs/guide.html",
          hasApiFile: true,
          tag: "v1",
        },
      },
      {
        name: "async-promise-and-zero-svg",
        enters: ["uploads-image-and-file", "size-bitmap-closed", "size-svg-fallback", "size-decode-failed", "edit-planned", "edit-cached"],
        history: {
          imgName: "diagram.svg",
          docName: "notes.txt",
          folder: "",
          bitmapW: 120,
          bitmapH: 80,
          svgW: 0,
          svgH: 0,
          editMode: "async-promise-ok",
          pageDir: "index.html",
          hasApiFile: false,
          tag: "v2",
        },
      },
      {
        name: "thenable-ok",
        enters: ["uploads-image-and-file", "size-bitmap-closed", "size-svg-fallback", "size-decode-failed", "edit-planned", "edit-cached"],
        history: {
          imgName: "shot.jpg",
          docName: "report.pdf",
          folder: "",
          bitmapW: 120,
          bitmapH: 80,
          svgW: 300,
          svgH: 200,
          editMode: "thenable-ok",
          pageDir: "index.html",
          hasApiFile: true,
          tag: "v1",
        },
      },
      {
        name: "refused-and-undefined",
        enters: ["uploads-image-and-file", "size-bitmap-closed", "size-svg-fallback", "size-decode-failed", "edit-error", "edit-cached"],
        history: {
          imgName: "photo.png",
          docName: "report.pdf",
          folder: "",
          bitmapW: 120,
          bitmapH: 80,
          svgW: 300,
          svgH: 200,
          editMode: "refused",
          pageDir: "index.html",
          hasApiFile: true,
          tag: "v1",
        },
      },
      {
        name: "undefined-return-case",
        enters: ["uploads-image-and-file", "size-bitmap-closed", "size-svg-fallback", "size-decode-failed", "edit-error", "edit-cached"],
        history: {
          imgName: "photo.png",
          docName: "notes.txt",
          folder: "",
          bitmapW: 120,
          bitmapH: 80,
          svgW: 300,
          svgH: 200,
          editMode: "undefined-return",
          pageDir: "index.html",
          hasApiFile: true,
          tag: "v1",
        },
      },
      {
        name: "throw-sync-case",
        enters: ["uploads-image-and-file", "size-bitmap-closed", "size-svg-fallback", "size-decode-failed", "edit-error", "edit-cached"],
        history: {
          imgName: "photo.png",
          docName: "notes.txt",
          folder: "",
          bitmapW: 120,
          bitmapH: 80,
          svgW: 300,
          svgH: 200,
          editMode: "throw-sync",
          pageDir: "index.html",
          hasApiFile: true,
          tag: "v2",
        },
      },
      {
        name: "reject-async-case",
        enters: ["uploads-image-and-file", "size-bitmap-closed", "size-svg-fallback", "size-decode-failed", "edit-error", "edit-cached"],
        history: {
          imgName: "photo.png",
          docName: "notes.txt",
          folder: "",
          bitmapW: 120,
          bitmapH: 80,
          svgW: 300,
          svgH: 200,
          editMode: "reject-async",
          pageDir: "index.html",
          hasApiFile: true,
          tag: "v1",
        },
      },
      {
        name: "timeout-default-case",
        enters: ["uploads-image-and-file", "size-bitmap-closed", "size-svg-fallback", "size-decode-failed", "edit-error", "edit-timeout"],
        history: {
          imgName: "photo.png",
          docName: "notes.txt",
          folder: "",
          bitmapW: 120,
          bitmapH: 80,
          svgW: 300,
          svgH: 200,
          editMode: "timeout-default",
          pageDir: "index.html",
          hasApiFile: true,
          tag: "v1",
        },
      },
      {
        name: "timeout-custom-case",
        enters: ["uploads-image-and-file", "size-bitmap-closed", "size-svg-fallback", "size-decode-failed", "edit-error", "edit-timeout"],
        history: {
          imgName: "photo.png",
          docName: "notes.txt",
          folder: "",
          bitmapW: 120,
          bitmapH: 80,
          svgW: 300,
          svgH: 200,
          editMode: "timeout-custom",
          pageDir: "index.html",
          hasApiFile: true,
          tag: "v2",
        },
      },
      {
        name: "syntax-err-case",
        enters: ["uploads-image-and-file", "size-bitmap-closed", "size-svg-fallback", "size-decode-failed", "edit-error"],
        history: {
          imgName: "photo.png",
          docName: "notes.txt",
          folder: "",
          bitmapW: 120,
          bitmapH: 80,
          svgW: 300,
          svgH: 200,
          editMode: "syntax-err",
          pageDir: "index.html",
          hasApiFile: true,
          tag: "v1",
        },
      },
      {
        name: "no-default-case",
        enters: ["uploads-image-and-file", "size-bitmap-closed", "size-svg-fallback", "size-decode-failed", "edit-error"],
        history: {
          imgName: "photo.png",
          docName: "notes.txt",
          folder: "",
          bitmapW: 120,
          bitmapH: 80,
          svgW: 300,
          svgH: 200,
          editMode: "no-default",
          pageDir: "index.html",
          hasApiFile: true,
          tag: "v1",
        },
      },
      {
        name: "primitive-default-case",
        enters: ["uploads-image-and-file", "size-bitmap-closed", "size-svg-fallback", "size-decode-failed", "edit-error"],
        history: {
          imgName: "photo.png",
          docName: "notes.txt",
          folder: "",
          bitmapW: 120,
          bitmapH: 80,
          svgW: 300,
          svgH: 200,
          editMode: "primitive-default",
          pageDir: "index.html",
          hasApiFile: true,
          tag: "v1",
        },
      },
      {
        name: "no-apply-case",
        enters: ["uploads-image-and-file", "size-bitmap-closed", "size-svg-fallback", "size-decode-failed", "edit-error"],
        history: {
          imgName: "photo.png",
          docName: "notes.txt",
          folder: "",
          bitmapW: 120,
          bitmapH: 80,
          svgW: 300,
          svgH: 200,
          editMode: "no-apply",
          pageDir: "index.html",
          hasApiFile: true,
          tag: "v1",
        },
      },
    ],
  },
  model: (h) => {
    const extIdx = h.imgName.lastIndexOf(".");
    const dupImg = `${h.imgName.slice(0, extIdx)}-2${h.imgName.slice(extIdx)}`;
    const prefix = h.folder ? `${h.folder}/` : "";
    const expectedApiPath = h.pageDir === "docs/guide.html" ? "docs/api.js" : "api.js";
    return {
      imgPath1: `images/${prefix}${h.imgName}`,
      imgPath2: `images/${prefix}${dupImg}`,
      docPath: `files/${prefix}${h.docName}`,
      nonImageSize: {},
      nonImageSkippedBitmap: true,
      bitmapSize: { width: h.bitmapW, height: h.bitmapH },
      bitmapClosed: true,
      svgSize: h.svgW > 0 ? { width: h.svgW, height: h.svgH } : {},
      svgRevoked: true,
      svgSrcSet: true,
      failedSvgSize: {},
      failedSvgRevoked: true,
      apiCodeNoMeta: null,
      apiCodeNoMetaReadCount: 0,
      apiCodeResolved: h.hasApiFile ? "export default {}" : null,
      apiCodeAskedPath: expectedApiPath,
      warmNullCreates: 0,
      editOutcome: expectedEditOutcome(h.editMode, h.tag),
      secondCallReusedCache:
        h.editMode !== "timeout-default" &&
        h.editMode !== "timeout-custom" &&
        h.editMode !== "syntax-err" &&
        h.editMode !== "no-default" &&
        h.editMode !== "primitive-default" &&
        h.editMode !== "no-apply",
      blobRevoked: true,
      timeoutCleared: h.editMode === "async-promise-ok" || h.editMode === "thenable-ok" || h.editMode === "reject-async",
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(h, observe) {
        // 1. pathFor
        const taken = new Set<string>();
        const relImg = h.folder ? `${h.folder}/` : undefined;
        const relDoc = h.folder ? `${h.folder}/` : undefined;
        const imgFile = makeFile(h.imgName, "image/png", relImg);
        const imgFile2 = makeFile(h.imgName, "image/png", relImg);
        const docFile = makeFile(h.docName, "application/pdf", relDoc);
        const imgPath1 = pathFor(imgFile, taken);
        const imgPath2 = pathFor(imgFile2, taken);
        const docPath = pathFor(docFile, taken);
        observe("reach", "uploads-image-and-file");

        // 2. imageSize (with controlled createImageBitmap, Image, URL.createObjectURL/revokeObjectURL)
        const saved = saveGlobals(["createImageBitmap", "Image"]);
        const origCreateObj = URL.createObjectURL;
        const origRevokeObj = URL.revokeObjectURL;
        let bitmapCalls = 0;
        let bitmapClosed = false;
        let bitmapShouldFail = false;
        let decodeShouldFail = false;
        let lastImgSrc = "";
        const revokedUrls: string[] = [];
        let createdBlobUrls = 0;
        let lastCreatedBlobUrl = "";

        try {
          saved.set("createImageBitmap", async () => {
            bitmapCalls++;
            if (bitmapShouldFail) throw new Error("not a bitmap");
            return {
              width: h.bitmapW,
              height: h.bitmapH,
              close() {
                bitmapClosed = true;
              },
            };
          });
          saved.set(
            "Image",
            class FakeImage {
              naturalWidth = h.svgW;
              naturalHeight = h.svgH;
              set src(v: string) {
                lastImgSrc = v;
              }
              get src() {
                return lastImgSrc;
              }
              async decode() {
                if (decodeShouldFail) throw new Error("decode failed");
              }
            }
          );

          URL.createObjectURL = ((obj: Blob | MediaSource) => {
            createdBlobUrls++;
            const u = origCreateObj.call(URL, obj);
            lastCreatedBlobUrl = u;
            return u;
          }) as typeof URL.createObjectURL;
          URL.revokeObjectURL = ((url: string) => {
            revokedUrls.push(url);
            origRevokeObj.call(URL, url);
          }) as typeof URL.revokeObjectURL;

          const nonImageSize = await imageSize(docFile);
          const nonImageSkippedBitmap = bitmapCalls === 0 && createdBlobUrls === 0;

          const bitmapSize = await imageSize(imgFile);
          observe("reach", "size-bitmap-closed");

          bitmapShouldFail = true;
          revokedUrls.length = 0;
          lastImgSrc = "";
          const svgSize = await imageSize(makeFile("pic.svg", "image/svg+xml"));
          const svgRevoked = revokedUrls.length === 1 && revokedUrls[0] === lastImgSrc;
          const svgSrcSet = lastImgSrc.startsWith("blob:");
          observe("reach", "size-svg-fallback");

          decodeShouldFail = true;
          revokedUrls.length = 0;
          const failedSvgSize = await imageSize(makeFile("bad.svg", "image/svg+xml"));
          const failedSvgRevoked = revokedUrls.length === 1;
          observe("reach", "size-decode-failed");

          // 3. apiCode
          let noMetaReads = 0;
          const apiCodeNoMeta = apiCode(h.pageDir, "<p>plain</p>", () => {
            noMetaReads++;
            return "unused";
          });
          const askedPaths: string[] = [];
          const apiCodeResolved = apiCode(h.pageDir, SAMPLE_HTML, (p) => {
            askedPaths.push(p);
            return h.hasApiFile ? "export default {}" : undefined;
          });

          // 4. warm(null) + warm(code) + runPageEdit
          createdBlobUrls = 0;
          revokedUrls.length = 0;
          warm(null);
          const warmNullCreates = createdBlobUrls;

          const code = makeApiModuleCode(h.editMode, h.tag, ++moduleNonce);
          let editOutcome: { kind: string; newHtml?: string; prefix?: string } = { kind: "unknown" };
          let secondCallReusedCache = false;
          let timeoutCleared = false;

          let warmPreloaded = true;
          if (h.editMode === "timeout-default" || h.editMode === "timeout-custom") {
            let resolveRevoked!: () => void;
            const revokedDone = new Promise<void>((r) => {
              resolveRevoked = r;
            });
            const prevRevoke = URL.revokeObjectURL;
            URL.revokeObjectURL = ((url: string) => {
              prevRevoke(url);
              resolveRevoked();
            }) as typeof URL.revokeObjectURL;
            try {
              const beforeWarm = createdBlobUrls;
              warm(code);
              if (createdBlobUrls === beforeWarm) {
                warmPreloaded = false;
              } else {
                await Promise.race([revokedDone, import(lastCreatedBlobUrl).catch(() => {})]);
              }
            } finally {
              URL.revokeObjectURL = prevRevoke;
            }
          }

          await withFakeTimers(async (timers) => {
            if (h.editMode === "timeout-default" || h.editMode === "timeout-custom") {
              if (!warmPreloaded) {
                editOutcome = { kind: "error", prefix: "warm-did-not-load" };
              } else {
                const p =
                  h.editMode === "timeout-default"
                    ? runPageEdit(code, SAMPLE_HTML, "go", { tag: h.tag })
                    : runPageEdit(code, SAMPLE_HTML, "go", { tag: h.tag }, 123);
                await flushMicrotasks(24);
                timers.fireNext();
                const res = await settledOr(p, { error: "__UNSETTLED__" });
                if ("error" in res) {
                  editOutcome = { kind: "error", prefix: res.error };
                  observe("reach", "edit-error");
                  observe("reach", "edit-timeout");
                }
              }
            } else {
              warm(code);
              const res = await runPageEdit(code, SAMPLE_HTML, "go", { tag: h.tag });
              if ("error" in res) {
                const matchedPrefix = expectedEditOutcome(h.editMode, h.tag).prefix ?? "";
                editOutcome = {
                  kind: "error",
                  prefix: res.error.startsWith(matchedPrefix) ? matchedPrefix : res.error,
                };
                observe("reach", "edit-error");
              } else {
                const st = EditorState.create({ doc: SAMPLE_HTML });
                const newHtml = st.update({ changes: res.changes }).state.doc.toString();
                editOutcome = { kind: "planned", newHtml };
                observe("reach", "edit-planned");
              }
              if (h.editMode === "async-promise-ok" || h.editMode === "thenable-ok" || h.editMode === "reject-async") {
                timeoutCleared = timers.entries.length > 0 && timers.pending().length === 0;
              }
              if (
                h.editMode !== "syntax-err" &&
                h.editMode !== "no-default" &&
                h.editMode !== "primitive-default" &&
                h.editMode !== "no-apply"
              ) {
                const beforeSecond = createdBlobUrls;
                await runPageEdit(code, SAMPLE_HTML, "go", { tag: h.tag });
                secondCallReusedCache = createdBlobUrls === beforeSecond;
                if (secondCallReusedCache) observe("reach", "edit-cached");
              }
            }
          });

          await flushMicrotasks(16);
          const blobRevoked = revokedUrls.length >= 1;

          observe("out", {
            imgPath1,
            imgPath2,
            docPath,
            nonImageSize,
            nonImageSkippedBitmap,
            bitmapSize,
            bitmapClosed,
            svgSize,
            svgRevoked,
            svgSrcSet,
            failedSvgSize,
            failedSvgRevoked,
            apiCodeNoMeta,
            apiCodeNoMetaReadCount: noMetaReads,
            apiCodeResolved,
            apiCodeAskedPath: askedPaths[0] ?? null,
            warmNullCreates,
            editOutcome,
            secondCallReusedCache,
            blobRevoked,
            timeoutCleared,
          });
        } finally {
          URL.createObjectURL = origCreateObj;
          URL.revokeObjectURL = origRevokeObj;
          saved.restore();
        }
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("room-uploads-placement-sizing-and-page-edits", "out", obsOf(trace, "out"), exp, "uploads/page-edits diverged") ?? pass,
  calibrations: [
    {
      name: "image-placed-in-files-caught",
      law: "room-uploads-placement-sizing-and-page-edits",
      difference: "diverged",
      history: "sync-ok-folder-and-svg-sizes",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? { checkpoint: o.checkpoint, value: { ...(o.value as Record<string, unknown>), imgPath1: "files/album/photo.png" } }
            : o
        ),
    },
  ],
  determinism: true,
});
