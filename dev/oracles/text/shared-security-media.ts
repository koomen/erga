// Oracles for shared security validators, media/attachments, head tags, and author colors:
//   - shared/agent-service.ts
//   - shared/avatars.ts
//   - shared/page-report.ts
//   - shared/picture.ts
//   - shared/attach.ts
//   - shared/page-head.ts
//   - shared/author.ts

import { Arbitrary, Schema } from "effect";
import {
  AGENT_SERVICE_KINDS,
  EMBEDDED_AGENT_MODES,
  validAgentServiceLogo,
  validAgentServiceName,
  validAgentServiceUrl,
} from "../../../shared/agent-service.ts";
import {
  checkAttachments,
  classify,
  fileRefs,
  IMAGE_TYPES,
  kb,
  MAX_FILES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_DATA,
  MAX_TEXT_BYTES,
  messageContent,
  refusal,
} from "../../../shared/attach.ts";
import { colorFor, PALETTE, sameAuthor, type Author } from "../../../shared/author.ts";
import { githubAvatar, googleAvatar, safeAvatar } from "../../../shared/avatars.ts";
import { base64 } from "../../../shared/bytes.ts";
import { HEAD_FIELDS, headOf, headUrl, tabTitle, withHead } from "../../../shared/page-head.ts";
import { FIX_ALL_REPORTED, FIX_REPORTED, noMarks, pageReport } from "../../../shared/page-report.ts";
import { base64PictureSize, PICTURE, PICTURES, pictureParts, pictureSize, tooLarge } from "../../../shared/picture.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

function makePng(width: number, height: number): Uint8Array {
  const b = new Uint8Array(32);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const dv = new DataView(b.buffer);
  dv.setUint32(16, width, false);
  dv.setUint32(20, height, false);
  return b;
}

function makeGif(width: number, height: number): Uint8Array {
  const b = new Uint8Array(32);
  b.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
  const dv = new DataView(b.buffer);
  dv.setUint16(6, width, true);
  dv.setUint16(8, height, true);
  return b;
}

function makeWebpVp8(width: number, height: number): Uint8Array {
  const b = new Uint8Array(32);
  b.set(
    [..."RIFF"].map((c) => c.charCodeAt(0)),
    0
  );
  b.set(
    [..."WEBPVP8 "].map((c) => c.charCodeAt(0)),
    8
  );
  const dv = new DataView(b.buffer);
  dv.setUint16(26, width | 0xc000, true);
  dv.setUint16(28, height | 0x4000, true);
  return b;
}

function makeWebpVp8L(width: number, height: number): Uint8Array {
  const b = new Uint8Array(32);
  b.set(
    [..."RIFF"].map((c) => c.charCodeAt(0)),
    0
  );
  b.set(
    [..."WEBPVP8L"].map((c) => c.charCodeAt(0)),
    8
  );
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  b[21] = bits & 0xff;
  b[22] = (bits >> 8) & 0xff;
  b[23] = (bits >> 16) & 0xff;
  b[24] = (bits >> 24) & 0xff;
  return b;
}

function makeWebpVp8X(width: number, height: number): Uint8Array {
  const b = new Uint8Array(32);
  b.set(
    [..."RIFF"].map((c) => c.charCodeAt(0)),
    0
  );
  b.set(
    [..."WEBPVP8X"].map((c) => c.charCodeAt(0)),
    8
  );
  const w = width - 1;
  const h = height - 1;
  b[24] = w & 0xff;
  b[25] = (w >> 8) & 0xff;
  b[26] = (w >> 16) & 0xff;
  b[27] = h & 0xff;
  b[28] = (h >> 8) & 0xff;
  b[29] = (h >> 16) & 0xff;
  return b;
}

function makeJpeg(width: number, height: number, extraApp0 = 0): Uint8Array {
  // SOI (2) + optional APP0 padding + RST0 (2) + 0xff fill (1) + DHT (6) + SOF0 (11) + tail
  const appLen = extraApp0 > 0 ? 4 + extraApp0 : 0;
  const b = new Uint8Array(Math.max(36, 2 + appLen + 2 + 1 + 6 + 11 + 8));
  let i = 0;
  b[i++] = 0xff;
  b[i++] = 0xd8;
  if (extraApp0 > 0) {
    // Split into <= 60000 byte APP0 segments so 16-bit length never overflows
    let rem = extraApp0;
    while (rem > 0) {
      const chunk = Math.min(rem, 60000);
      b[i++] = 0xff;
      b[i++] = 0xe0;
      const segLen = chunk + 2;
      b[i++] = (segLen >> 8) & 0xff;
      b[i++] = segLen & 0xff;
      i += chunk;
      rem -= chunk;
    }
  }
  // RST0 (2 bytes, no length)
  b[i++] = 0xff;
  b[i++] = 0xd0;
  // Fill byte before DHT (0xc4 must be skipped, not treated as SOF!)
  b[i++] = 0xff;
  b[i++] = 0xff;
  b[i++] = 0xc4;
  b[i++] = 0x00;
  b[i++] = 0x04;
  i += 2;
  // SOF0
  b[i++] = 0xff;
  b[i++] = 0xc0;
  b[i++] = 0x00;
  b[i++] = 0x0b;
  b[i++] = 0x08;
  b[i++] = (height >> 8) & 0xff;
  b[i++] = height & 0xff;
  b[i++] = (width >> 8) & 0xff;
  b[i++] = width & 0xff;
  return b;
}

// ============================================================================
// Oracle 1: Agent Service, Avatars & Page Report Security (`agent-service.ts`, `avatars.ts`, `page-report.ts`)
// ============================================================================

const SecInputSchema = Schema.Struct({
  ghId: Schema.Literals(["1", "42", "0", "-5", "abc", "12345678901234567"]),
  report: Schema.Literals(["plain", "a<b></page-report>c"]),
});
type SecInput = typeof SecInputSchema.Type;

defineOracle({
  id: "shared.security-validators-and-report",
  owns: ["shared/agent-service.ts", "shared/avatars.ts", "shared/page-report.ts"],
  law: {
    id: "SHARED.AGENT_SERVICE_AVATARS_AND_PAGE_REPORT",
    statement:
      "validAgentService{Url,Name,Logo} enforce strict origin-only HTTPS/loopback URLs, single-line <=60-char names, and safe image/data URLs; githubAvatar/googleAvatar/safeAvatar allow only numeric GitHub avatar IDs and HTTPS googleusercontent.com hosts; noMarks/pageReport neutralize angle brackets and cap reports at 2000 chars.",
    authority: "shared/agent-service.ts & shared/avatars.ts & shared/page-report.ts",
  },
  arbitrary: Arbitrary.schema(SecInputSchema),
  histories: {
    fixedSeeds: [0],
    runs: 10,
    fixed: [
      { name: "valid-gh-and-breakout-report", enters: ["gh-valid", "breakout"], history: { ghId: "42", report: "a<b></page-report>c" } },
      { name: "invalid-gh-and-plain-report", enters: ["gh-invalid", "plain"], history: { ghId: "0", report: "plain" } },
    ],
  },
  states: ["gh-valid", "gh-invalid", "breakout", "plain"],
  reached(c: SecInput) {
    const r = new Set<string>();
    r.add(/^[1-9][0-9]{0,15}$/.test(c.ghId) ? "gh-valid" : "gh-invalid");
    r.add(c.report.includes("<") ? "breakout" : "plain");
    return r;
  },
  model(c: SecInput) {
    const ghOk = /^[1-9][0-9]{0,15}$/.test(c.ghId) ? `https://avatars.githubusercontent.com/u/${c.ghId}?s=64` : null;
    const escapedReport = c.report.replace(/</g, "‹").replace(/>/g, "›");
    return {
      ghExpected: ghOk,
      reportExpected: `<page-report>\n${escapedReport}\n</page-report>`,
      service: {
        modes: ["builtin", "service"],
        kinds: ["quartermaster"],
        urlEmpty: { value: "" },
        urlHttpsTrimmed: { value: "https://agent.example.com" },
        urlLocalhost: { value: "http://localhost:8787" },
        urlLoopbackIp: { value: "http://127.0.0.1:9000" },
        urlTooLong: true,
        urlInvalid: true,
        urlHttpRemote: true,
        urlWithPath: true,
        urlWithCreds: true,
        nameValid: { value: "My Agent" },
        name60Ok: true,
        name61Bad: true,
        nameNewlineBad: true,
        nameTabBad: true,
        logoEmpty: { value: "" },
        logoPngData: { value: "data:image/png;base64,abc" },
        logoSvgData: { value: "data:image/svg+xml,<svg/>" },
        logoHttps: { value: "https://cdn.example.com/mark.webp" },
        logoTooBig: true,
        logoGifBad: true,
        logoHttpBad: true,
        logoSpaceBad: true,
      },
      avatars: {
        googleResized: "https://lh3.googleusercontent.com/a/xyz=s64-c",
        googleRootHost: "https://googleusercontent.com/pic=s64-c",
        googleHttpNull: null,
        googlePortNull: null,
        googleSpoofNull: null,
        googleEmptyNull: null,
        safeGhOk: "https://avatars.githubusercontent.com/u/77?s=64",
        safeGhZeroNull: null,
        safeGhExtraPathNull: null,
        safeGoogleOk: "https://lh3.googleusercontent.com/a/xyz=s64-c",
        safeOtherNull: null,
        safeBadUrlNull: null,
      },
      reportConst: {
        hasFixStrings: true,
        cappedLen: 2000,
        noAngleBracketsInside: true,
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(c: SecInput, observe) {
        const longUrl = `https://a.example.com/${"x".repeat(300)}`;
        const longLogo = `https://cdn.example.com/${"x".repeat(200_000)}`;
        const repLong = pageReport(`${"<".repeat(2500)}`);
        const innerLong = repLong.slice("<page-report>\n".length, -"\n</page-report>".length);

        observe("sec", {
          ghExpected: githubAvatar(c.ghId),
          reportExpected: pageReport(c.report),
          service: {
            modes: [...EMBEDDED_AGENT_MODES],
            kinds: [...AGENT_SERVICE_KINDS],
            urlEmpty: validAgentServiceUrl("  "),
            urlHttpsTrimmed: validAgentServiceUrl("  https://agent.example.com///  "),
            urlLocalhost: validAgentServiceUrl("http://localhost:8787/"),
            urlLoopbackIp: validAgentServiceUrl("http://127.0.0.1:9000"),
            urlTooLong: "problem" in validAgentServiceUrl(longUrl),
            urlInvalid: "problem" in validAgentServiceUrl("not a url"),
            urlHttpRemote: "problem" in validAgentServiceUrl("http://agent.example.com"),
            urlWithPath: "problem" in validAgentServiceUrl("https://agent.example.com/api"),
            urlWithCreds: "problem" in validAgentServiceUrl("https://u:p@agent.example.com"),
            nameValid: validAgentServiceName("  My Agent  "),
            name60Ok: "value" in validAgentServiceName("a".repeat(60)),
            name61Bad: "problem" in validAgentServiceName("a".repeat(61)),
            nameNewlineBad: "problem" in validAgentServiceName("a\nb"),
            nameTabBad: "problem" in validAgentServiceName("a\tb"),
            logoEmpty: validAgentServiceLogo("   "),
            logoPngData: validAgentServiceLogo("data:image/png;base64,abc"),
            logoSvgData: validAgentServiceLogo("data:image/svg+xml,<svg/>"),
            logoHttps: validAgentServiceLogo("https://cdn.example.com/mark.webp"),
            logoTooBig: "problem" in validAgentServiceLogo(longLogo),
            logoGifBad: "problem" in validAgentServiceLogo("data:image/gif;base64,abc"),
            logoHttpBad: "problem" in validAgentServiceLogo("http://cdn.example.com/mark.png"),
            logoSpaceBad: "problem" in validAgentServiceLogo("https://cdn.example.com/a b.png"),
          },
          avatars: {
            googleResized: googleAvatar("https://lh3.googleusercontent.com/a/xyz=s96-c"),
            googleRootHost: googleAvatar("https://googleusercontent.com/pic"),
            googleHttpNull: googleAvatar("http://lh3.googleusercontent.com/a/xyz"),
            googlePortNull: googleAvatar("https://lh3.googleusercontent.com:8443/a/xyz"),
            googleSpoofNull: googleAvatar("https://evilgoogleusercontent.com/a/xyz"),
            googleEmptyNull: googleAvatar(null),
            safeGhOk: safeAvatar("https://avatars.githubusercontent.com/u/77?s=64"),
            safeGhZeroNull: safeAvatar("https://avatars.githubusercontent.com/u/0"),
            safeGhExtraPathNull: safeAvatar("https://avatars.githubusercontent.com/u/77/extra"),
            safeGoogleOk: safeAvatar("https://lh3.googleusercontent.com/a/xyz=s64-c"),
            safeOtherNull: safeAvatar("https://evil.example.com/pic.png"),
            safeBadUrlNull: safeAvatar("http://[::1"),
          },
          reportConst: {
            hasFixStrings: FIX_REPORTED.includes("page-report") && FIX_ALL_REPORTED.includes("page-reports"),
            cappedLen: innerLong.length,
            noAngleBracketsInside: !noMarks("<script>").includes("<") && !noMarks("<script>").includes(">"),
          },
        });
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("SHARED.AGENT_SERVICE_AVATARS_AND_PAGE_REPORT", "sec", obsOf(trace, "sec"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-spoofed-google-avatar-host",
      law: "SHARED.AGENT_SERVICE_AVATARS_AND_PAGE_REPORT",
      history: "valid-gh-and-breakout-report",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "sec"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  avatars: {
                    ...((o.value as Record<string, unknown>).avatars as Record<string, unknown>),
                    googleSpoofNull: "https://evilgoogleusercontent.com/a/xyz=s64-c",
                  },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Pictures & Attachments (`shared/picture.ts`, `shared/attach.ts`)
// ============================================================================

const PicSizeSchema = Schema.Struct({
  w: Schema.Literals([100, 800, 1280, 2400]),
  h: Schema.Literals([100, 600, 2600, 4000]),
});
type PicSize = typeof PicSizeSchema.Type;

defineOracle({
  id: "shared.picture-and-attachments",
  owns: ["shared/picture.ts", "shared/attach.ts"],
  law: {
    id: "SHARED.PICTURE_HEADERS_PARTS_AND_ATTACHMENTS",
    statement:
      "pictureSize/base64PictureSize decode PNG, GIF, WebP (VP8/VP8L/VP8X), and JPEG headers safely; tooLarge enforces 3000px/10MB limits; pictureParts splits tall captures into equal model-readable slices; classify/refusal/checkAttachments/fileRefs/messageContent validate and format image and text attachments.",
    authority: "shared/picture.ts & shared/attach.ts",
  },
  arbitrary: Arbitrary.schema(PicSizeSchema),
  histories: {
    fixedSeeds: [0],
    runs: 12,
    fixed: [
      { name: "small-single-part", enters: ["single-part"], history: { w: 800, h: 600 } },
      { name: "tall-multi-part", enters: ["multi-part"], history: { w: 1280, h: 4000 } },
    ],
  },
  states: ["single-part", "multi-part"],
  reached(p: PicSize) {
    const parts = pictureParts(p.w, p.h);
    return new Set([parts.length === 1 ? "single-part" : "multi-part"]);
  },
  model(p: PicSize) {
    const rows = Math.floor(PICTURE.patches / Math.ceil(p.w / PICTURE.patch)) * PICTURE.patch;
    const count = Math.ceil(p.h / Math.min(PICTURE.edge, Math.max(PICTURE.patch, rows)));
    const each = Math.ceil(p.h / count);
    const parts = Array.from({ length: count }, (_, i) => Math.min(each, p.h - i * each));
    return {
      parts,
      partsSum: p.h,
      picture: {
        constsOk: true,
        shortNull: null,
        png: { width: 70000, height: 240 },
        gif: { width: 120, height: 80 },
        vp8: { width: 640, height: 480 },
        vp8l: { width: 321, height: 213 },
        vp8x: { width: 1920, height: 1080 },
        webpUnknown: null,
        jpeg: { width: 1024, height: 768 },
        jpegLongB64: { width: 800, height: 600 },
        jpegBadMarker: null,
        notImage: null,
        b64Bad: null,
        tooLargeOk: null,
        tooLargePx: true,
        tooLargeBytes: true,
      },
      attach: {
        constsOk: true,
        classifyImgMime: { kind: "image", mimeType: "image/png" },
        classifyImgExt: { kind: "image", mimeType: "image/webp" },
        classifyTextExt: { kind: "text", mimeType: "text/plain" },
        classifyMakefile: { kind: "text", mimeType: "text/plain" },
        classifySvgMime: { kind: "text", mimeType: "image/svg+xml" },
        classifyUnknown: null,
        kbB: "512 B",
        kbK: "2 KB",
        kbM: "2.0 MB",
        refusalOk: null,
        refusalUnknown: true,
        refusalBigImg: true,
        refusalBigText: true,
        checkNull: [],
        checkNotArray: "the attachments aren't a list",
        checkTooMany: true,
        checkMalformed: "an attachment is malformed",
        checkBadImgMime: true,
        checkBadBase64: true,
        checkHugePngPx: true,
        checkBigText: true,
        checkBadKind: true,
        checkValidCount: 2,
        checkValidThumbKept: true,
        checkInvalidThumbDropped: true,
        checkEmptyNameFallback: "file",
        fileRefsOk: true,
        msgPlain: "hello",
        msgWithFilesKinds: ["text", "file", "file"],
        msgHasEscapedTextAndBlob: true,
        msgNoBlobSingular: true,
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(p: PicSize, observe) {
        const parts = pictureParts(p.w, p.h);
        const smallPngB64 = base64(makePng(100, 100));
        const hugePngB64 = base64(makePng(3001, 100));
        const longJpegB64 = base64(makeJpeg(800, 600, 70_000));
        const webpBad = new Uint8Array(32);
        webpBad.set(
          [..."RIFF0000WEBPVP8Z"].map((c) => c.charCodeAt(0)),
          0
        );
        const badJpeg = new Uint8Array(32);
        badJpeg[0] = 0xff;
        badJpeg[1] = 0xd8;
        badJpeg[2] = 0x00;

        const validChecked = checkAttachments([
          {
            name: "",
            kind: "image",
            mimeType: "image/png",
            data: smallPngB64,
            size: 32,
            thumb: "data:image/png;base64,AA==",
          },
          {
            name: "a.ts",
            kind: "text",
            mimeType: "text/plain",
            data: "const x = 1;",
            size: 12,
          },
        ]);
        const badThumbChecked = checkAttachments([
          {
            name: "p.png",
            kind: "image",
            mimeType: "image/png",
            data: smallPngB64,
            size: 32,
            thumb: "javascript:alert(1)",
          },
        ]);

        const refs = Array.isArray(validChecked) ? fileRefs(validChecked) : [];
        const msgMulti = messageContent("look", [
          { name: 'a"b.txt', kind: "text", mimeType: "text/plain", data: "hi", size: 2 },
          { name: "one.png", kind: "image", mimeType: "image/png", data: smallPngB64, size: 32, blob: "sha1" },
          { name: "two.png", kind: "image", mimeType: "image/png", data: smallPngB64, size: 32 },
        ]);
        const msgSingle = messageContent("", [{ name: "one.png", kind: "image", mimeType: "image/png", data: smallPngB64, size: 32 }]);

        observe("pic", {
          parts,
          partsSum: parts.reduce((a, b) => a + b, 0),
          picture: {
            constsOk: PICTURE.side === 3000 && PICTURES.high.count === 200 && PICTURES.low.count === 100,
            shortNull: pictureSize(new Uint8Array(10)),
            png: pictureSize(makePng(70000, 240)),
            gif: pictureSize(makeGif(120, 80)),
            vp8: pictureSize(makeWebpVp8(640, 480)),
            vp8l: pictureSize(makeWebpVp8L(321, 213)),
            vp8x: pictureSize(makeWebpVp8X(1920, 1080)),
            webpUnknown: pictureSize(webpBad),
            jpeg: pictureSize(makeJpeg(1024, 768)),
            jpegLongB64: base64PictureSize(longJpegB64),
            jpegBadMarker: pictureSize(badJpeg),
            notImage: pictureSize(new Uint8Array(40)),
            b64Bad: base64PictureSize("!!!not-base64!!!"),
            tooLargeOk: tooLarge({ width: 3000, height: 3000 }, PICTURE.data),
            tooLargePx: (tooLarge({ width: 3001, height: 100 }, 0) ?? "").includes("3001×100 px"),
            tooLargeBytes: (tooLarge(null, PICTURE.data + 1) ?? "").includes("MB as base64"),
          },
          attach: {
            constsOk:
              MAX_FILES === 8 &&
              MAX_TEXT_BYTES === 256 * 1024 &&
              MAX_IMAGE_BYTES === 20 * 1024 * 1024 &&
              MAX_IMAGE_DATA === 5 * 1024 * 1024 &&
              IMAGE_TYPES.png === "image/png",
            classifyImgMime: classify("x", "image/png"),
            classifyImgExt: classify("dir/PIC.WEBP", ""),
            classifyTextExt: classify("notes.md", ""),
            classifyMakefile: classify("Makefile", ""),
            classifySvgMime: classify("x.unknown", "image/svg+xml"),
            classifyUnknown: classify("a.bin", "application/octet-stream"),
            kbB: kb(512),
            kbK: kb(2048),
            kbM: kb(2 * 1024 * 1024),
            refusalOk: refusal("a.png", "image/png", 100),
            refusalUnknown: (refusal("a.bin", "application/octet-stream", 10) ?? "").includes("can't be attached"),
            refusalBigImg: (refusal("a.png", "image/png", MAX_IMAGE_BYTES + 1) ?? "").includes("images can be up to"),
            refusalBigText: (refusal("a.txt", "text/plain", MAX_TEXT_BYTES + 1) ?? "").includes("text files can be up to"),
            checkNull: checkAttachments(null),
            checkNotArray: checkAttachments("nope"),
            checkTooMany: typeof checkAttachments(Array.from({ length: 9 }, () => ({}))) === "string",
            checkMalformed: checkAttachments([null]),
            checkBadImgMime:
              typeof checkAttachments([{ name: "x", kind: "image", mimeType: "image/bmp", data: "AA==", size: 1 }]) === "string",
            checkBadBase64:
              typeof checkAttachments([{ name: "x", kind: "image", mimeType: "image/png", data: "bad!base64", size: 1 }]) === "string",
            checkHugePngPx:
              typeof checkAttachments([{ name: "x", kind: "image", mimeType: "image/png", data: hugePngB64, size: 32 }]) === "string",
            checkBigText:
              typeof checkAttachments([
                { name: "x", kind: "text", mimeType: "text/plain", data: "a".repeat(MAX_TEXT_BYTES + 1), size: 1 },
              ]) === "string",
            checkBadKind: typeof checkAttachments([{ name: "x", kind: "video", mimeType: "video/mp4", data: "a", size: 1 }]) === "string",
            checkValidCount: Array.isArray(validChecked) ? validChecked.length : -1,
            checkValidThumbKept: Array.isArray(validChecked) && validChecked[0].thumb === "data:image/png;base64,AA==",
            checkInvalidThumbDropped: Array.isArray(badThumbChecked) && badThumbChecked[0].thumb === undefined,
            checkEmptyNameFallback: Array.isArray(validChecked) ? validChecked[0].name : "",
            fileRefsOk: refs.length === 2 && refs[0].thumb === "data:image/png;base64,AA==" && !("thumb" in refs[1]),
            msgPlain: messageContent("hello"),
            msgWithFilesKinds: Array.isArray(msgMulti) ? msgMulti.map((x) => x.type) : [],
            msgHasEscapedTextAndBlob:
              Array.isArray(msgMulti) &&
              msgMulti[0].type === "text" &&
              msgMulti[0].text.includes('<file name="a&quot;b.txt">') &&
              msgMulti[0].text.includes("Attached images: one.png, two.png") &&
              msgMulti[0].text.includes('{"blob": "sha1"}'),
            msgNoBlobSingular:
              Array.isArray(msgSingle) && msgSingle[0].type === "text" && msgSingle[0].text === "(Attached image: one.png)",
          },
        });
      },
    },
  ],
  check(_p, trace, expected) {
    return differs("SHARED.PICTURE_HEADERS_PARTS_AND_ATTACHMENTS", "pic", obsOf(trace, "pic"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-oversized-png-accepted",
      law: "SHARED.PICTURE_HEADERS_PARTS_AND_ATTACHMENTS",
      history: "small-single-part",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "pic"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  attach: {
                    ...((o.value as Record<string, unknown>).attach as Record<string, unknown>),
                    checkHugePngPx: false,
                  },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 3: Page Head Tags & Author Colors (`shared/page-head.ts`, `shared/author.ts`)
// ============================================================================

const HeadCaseSchema = Schema.Struct({
  title: Schema.Literals(["My Page", "A & <B>", "Untitled"]),
  user: Schema.Literals(["alice", "bob", "carol"]),
});
type HeadCase = typeof HeadCaseSchema.Type;

defineOracle({
  id: "shared.page-head-and-author",
  owns: ["shared/page-head.ts", "shared/author.ts"],
  law: {
    id: "SHARED.PAGE_HEAD_TAGS_AND_AUTHOR_COLOR",
    statement:
      "headOf/withHead round-trip title, description, icon, and og:image cleanly across existing/missing <head> elements, removals, and HTML escaping; tabTitle replaces Untitled/empty with fallback; headUrl resolves relative paths and safe schemes only; colorFor assigns deterministic opposite palette colors and sameAuthor compares all fields.",
    authority: "shared/page-head.ts & shared/author.ts",
  },
  arbitrary: Arbitrary.schema(HeadCaseSchema),
  histories: {
    fixedSeeds: [0],
    runs: 12,
    fixed: [
      { name: "escaped-title", enters: ["custom-title"], history: { title: "A & <B>", user: "alice" } },
      { name: "untitled-fallback", enters: ["untitled-title"], history: { title: "Untitled", user: "bob" } },
    ],
  },
  states: ["custom-title", "untitled-title"],
  reached(c: HeadCase) {
    return new Set([c.title.toLowerCase() === "untitled" ? "untitled-title" : "custom-title"]);
  },
  model(c: HeadCase) {
    return {
      fields: ["title", "description", "icon", "image"],
      roundTripTitle: c.title,
      tab: c.title.toLowerCase() === "untitled" ? "Fallback" : c.title,
      headChecks: {
        parsedAll4: {
          title: "Hello & World",
          description: "A summary",
          icon: "fav.svg",
          image: "og.png",
        },
        noOpUnchanged: true,
        removedAloneLineClean: true,
        removedInlineClean: true,
        insertedNoHeadHtml: true,
        insertedNoHeadBare: true,
        insertedAfterCharset: true,
        urlDataImg: "data:image/png;base64,AA==",
        urlRelative: "/_d/tok/sub/pic.png?v=1",
        urlHttps: "https://cdn.example.com/a.png",
        urlJavascriptNull: null,
        urlBadNull: null,
      },
      authorChecks: {
        personInPalette: true,
        agentInPalette: true,
        agentIsOpposite: true,
        sameTrue: true,
        sameUndefFalse: false,
        sameDiffViaFalse: false,
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(c: HeadCase, observe) {
        const baseDoc = `<!doctype html><html><head>\n  <meta charset="utf-8">\n  <title>Hello &amp; World</title>\n  <meta name="description" content='A summary'>\n  <link rel="shortcut icon" href=fav.svg>\n  <meta property="og:image" content="og.png">\n</head><body><title>Ignored</title></body></html>`;
        const parsedAll4 = headOf(baseDoc);
        const updated = withHead(baseDoc, { title: c.title });
        const roundTripTitle = headOf(updated).title ?? "";
        const tab = tabTitle(headOf(updated), "Fallback");

        const noOp = withHead(baseDoc, { title: "Hello & World", description: undefined });
        const removedAlone = withHead(baseDoc, { description: "" });
        const inlineDoc = `<head><title>A</title><meta name="description" content="B"></head>`;
        const removedInline = withHead(inlineDoc, { description: "" });
        const noHeadHtml = withHead("<!doctype html><html><body>hi</body></html>", { title: "New" });
        const noHeadBare = withHead("<p>hi</p>", { icon: "a.ico" });
        const afterCharset = withHead(`<head>\n  <meta charset="utf-8">\n</head>`, { description: "Desc" });

        const pCol = colorFor(c.user, false);
        const aCol = colorFor(c.user, true);
        const pIdx = PALETTE.indexOf(pCol);
        const aIdx = PALETTE.indexOf(aCol);
        const a1: Author = { user: c.user, name: "Ada", color: pCol, kind: "person", avatar: "https://a", via: undefined };
        const a2: Author = { ...a1 };
        const a3: Author = { ...a1, via: "their agent" };

        observe("headAuthor", {
          fields: [...HEAD_FIELDS],
          roundTripTitle,
          tab,
          headChecks: {
            parsedAll4,
            noOpUnchanged: noOp === baseDoc,
            removedAloneLineClean: !removedAlone.includes("description") && !removedAlone.includes("\n\n"),
            removedInlineClean: removedInline === "<head><title>A</title></head>",
            insertedNoHeadHtml: headOf(noHeadHtml).title === "New" && noHeadHtml.includes("<html>\n<head>\n<title>New</title>\n</head>"),
            insertedNoHeadBare: headOf(noHeadBare).icon === "a.ico" && noHeadBare.startsWith("<head>\n"),
            insertedAfterCharset: afterCharset.includes('<meta charset="utf-8">\n  <meta name="description" content="Desc">'),
            urlDataImg: headUrl("data:image/png;base64,AA==", "index.html", "/_d/tok/"),
            urlRelative: headUrl("pic.png?v=1", "sub/page.html", "/_d/tok/"),
            urlHttps: headUrl("https://cdn.example.com/a.png", "index.html", "/_d/tok/"),
            urlJavascriptNull: headUrl("javascript:alert(1)", "index.html", "/_d/tok/"),
            urlBadNull: headUrl("http://[::1", "index.html", "/_d/tok/"),
          },
          authorChecks: {
            personInPalette: pIdx >= 0,
            agentInPalette: aIdx >= 0,
            agentIsOpposite: aIdx === (pIdx + PALETTE.length / 2) % PALETTE.length,
            sameTrue: sameAuthor(a1, a2),
            sameUndefFalse: sameAuthor(undefined, a2),
            sameDiffViaFalse: sameAuthor(a1, a3),
          },
        });
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("SHARED.PAGE_HEAD_TAGS_AND_AUTHOR_COLOR", "headAuthor", obsOf(trace, "headAuthor"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-javascript-head-url",
      law: "SHARED.PAGE_HEAD_TAGS_AND_AUTHOR_COLOR",
      history: "escaped-title",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "headAuthor"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  headChecks: {
                    ...((o.value as Record<string, unknown>).headChecks as Record<string, unknown>),
                    urlJavascriptNull: "javascript:alert(1)",
                  },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});
