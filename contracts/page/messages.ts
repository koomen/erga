// Untrusted postMessage contract between the viewer/editor shell (client/) and a document's iframe (pages origin).
// Every message coming from a document frame is untrusted: a document's own script runs in the same origin and can
// post any object.
//
// Prototype branch (`effect-client-prototype`): each `FromPage` variant is declared once as an Effect 4 `Schema`
// (`FromPageSchema`); its TypeScript type (`FromPage`) and decoders (`decodeFromPageEffect`, `decodeFromPage`) both
// derive from it. Zero `page-runtime/` files value-import this module (`page-problems.ts` uses `import type` only), so
// `frame.js` and inline scripts stay free of Effect.

import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { Pending } from "../room/socket";
import type { EditMode } from "./mode";
import type { ToolAsk } from "./reader";

/** Typed failure when an untrusted postMessage payload from the document frame fails `FromPageSchema`. */
export class InvalidPageMessage extends Data.TaggedError("InvalidPageMessage")<{
  readonly reason: string;
  readonly raw: unknown;
}> {}

/** The page's canvas backdrop description, rendered behind the frame by the viewer band. */
export interface PageCanvas {
  image?: unknown;
  color?: unknown;
  size?: unknown;
  position?: unknown;
  repeat?: unknown;
  x?: unknown;
  y?: unknown;
  w?: unknown;
  h?: unknown;
  tile?: unknown;
  fixed?: unknown;
  zoom?: unknown;
  files?: unknown[];
}

/** Messages sent from the viewer/editor shell to a document iframe. */
export type ToPage =
  | EditMode
  | ToolAsk
  | { type: "erga-mod"; on: boolean }
  | { type: "erga-out" }
  | { type: "erga-reload-stop" }
  | { type: "erga-notes"; notes: number }
  | { type: "erga-corners"; corners: [number, number] }
  | { type: "erga-alert-act"; key: string; action: string; row?: string }
  | { type: "erga-uploads"; files: unknown[]; landed: string[] }
  | { type: "erga-uploads-of"; files: Record<string, Pending> }
  | { type: "erga-upload-remove"; path: string }
  | { type: "erga-leave" }
  | { type: "erga-focus" }
  | { type: "erga-room"; px: number; inset: unknown }
  | { type: "erga-address"; address: string }
  | { type: "erga-hash"; hash: string }
  | { type: "erga-sync" }
  | { type: "erga-print" }
  | { type: "erga-llm-answer"; id: number; answer: unknown }
  | { type: "erga-zoomed"; on: boolean; scale?: number }
  | { type: "erga-zoom-aim"; x: number; y: number; to: number; w: number }
  | { type: "erga-page-zoom"; by: number }
  | { type: "erga-full"; on: boolean }
  | { type: "erga-arrow"; key: "ArrowLeft" | "ArrowRight" }
  | { type: "erga-warm" }
  | { type: "erga-prefetch" }
  | { type: "erga-files"; id: number; paths: string[]; files: string }
  | { type: "erga-patch"; id: number; page: string; files: string }
  | { type: "erga-comments"; shown: boolean }
  | { type: "erga-comment-height"; card: string; height: number }
  | { type: "erga-comment-sent"; card: string; thread?: string }
  | { type: "erga-comment-cancel"; card: string }
  | { type: "erga-comment-turn"; card: string; thread: string }
  | { type: "erga-comment-answered"; card: string; thread: string }
  | { type: "erga-comment-failed"; card: string; error: string };

// ------------------------------------------------------------------ Effect 4 Schema combinators & FromPageSchema

const Str = Schema.String;
const Num = Schema.Number;
const Bool = Schema.Boolean;
const Literal = Schema.Literal;
const Literals = Schema.Literals;
const Struct = Schema.Struct;
const Union = Schema.Union;
const Unknown = Schema.Unknown;
const Rec = Schema.Record;
const opt = Schema.optionalKey;
const isObj = (v: unknown): v is Record<string, unknown> => v != null && typeof v == "object" && !Array.isArray(v);
const isFiniteNum = (v: unknown): v is number => typeof v == "number" && Number.isFinite(v);
const map = <A, B>(decode: (a: A) => B, encode: (b: B) => A) => SchemaTransformation.transform<B, A>({ decode, encode });

const FiniteNum = Num.check(Schema.isFinite());
const PositiveFloor = FiniteNum.pipe(
  Schema.decodeTo(
    Num,
    map(
      (n) => Math.max(1, Math.floor(n)),
      (n) => n
    )
  )
);
const clamped = (max: number) =>
  Str.pipe(
    Schema.decodeTo(
      Str,
      map(
        (s) => s.slice(0, max),
        (s) => s
      )
    )
  );
const defaultUnknown = <T>(to: Schema.Codec<T, T>, decode: (v: unknown) => T, fallback: T) =>
  Unknown.pipe(
    Schema.decodeTo(
      to,
      map(decode, (b: T): unknown => b)
    ),
    Schema.withDecodingDefault(Effect.succeed(fallback))
  );

const FlagTrue = defaultUnknown(Bool, (v) => v === true, false);
const TruthyBool = defaultUnknown(Bool, (v) => Boolean(v), false);
const FiniteOrZero = defaultUnknown(Num, (v) => (isFiniteNum(v) ? v : 0), 0);
const ClampedOrEmpty = (max: number) => defaultUnknown(Str, (v) => (typeof v == "string" ? v.slice(0, max) : ""), "");
const SafeIcon = defaultUnknown(
  Str,
  (v) =>
    typeof v == "string" && v.length > 0 && v.length < 100_000 && /^(https?:\/\/|data:image\/)/i.test(v) && !/[\x00-\x1f\x7f]/.test(v)
      ? v
      : "",
  ""
);
const RawRecord = Rec(Str, Unknown);

const isCleanNavPath = (path: string): boolean => {
  if (path.length > 1000) return false;
  if (!path) return true;
  if (!/\.html$/i.test(path) || /[\\?#\x00-\x1f\x7f]/.test(path)) return false;
  const decoded = Effect.runSync(
    Effect.try({ try: () => decodeURIComponent(path), catch: () => null }).pipe(Effect.catch(() => Effect.succeed(null)))
  );
  if (decoded == null || /[\\?#\x00-\x1f\x7f]/.test(decoded)) return false;
  const bad = (s: string) => s.split("/").some((p) => !p || p == ".." || p.startsWith(".") || p == "node_modules");
  return !bad(path) && !bad(decoded);
};

export const NavPathSchema = Str.check(Schema.makeFilter(isCleanNavPath, { identifier: "NavPath" }));

/** Keyboard shortcut reported from the document frame. */
export const PageKeysSchema = Struct({
  key: Str.check(Schema.isMaxLength(30)),
  metaKey: TruthyBool,
  ctrlKey: TruthyBool,
  shiftKey: TruthyBool,
  altKey: TruthyBool,
});
export type PageKeys = typeof PageKeysSchema.Type;

const ResourceProblemSchema = Struct({
  kind: Literal("resource"),
  tag: Str.check(Schema.isMinLength(1)).pipe(
    Schema.decodeTo(
      Str,
      map(
        (s) => s.slice(0, 50),
        (s) => s
      )
    )
  ),
  url: Str.check(Schema.isMinLength(1)).pipe(
    Schema.decodeTo(
      Str,
      map(
        (s) => s.slice(0, 2000),
        (s) => s
      )
    )
  ),
});
const ScriptProblemSchema = Struct({
  kind: Literal("script"),
  message: clamped(500),
  file: ClampedOrEmpty(2000),
  line: FiniteOrZero,
  stack: opt(Unknown),
}).pipe(
  Schema.decodeTo(
    Struct({ kind: Literal("script"), message: Str, file: Str, line: Num, stack: opt(Str) }),
    map(
      (p) => ({
        kind: "script" as const,
        message: p.message,
        file: p.file,
        line: p.line,
        ...(typeof p.stack == "string" ? { stack: p.stack.slice(0, 4000) } : {}),
      }),
      (p) => p
    )
  )
);

/** A problem reported by the document frame (resource failed to load or uncaught script error). */
export const PageProblemPayloadSchema = Struct({
  problem: Union([ResourceProblemSchema, ScriptProblemSchema]),
  base: clamped(2000),
});
export type PageProblem = (typeof PageProblemPayloadSchema.Type)["problem"];

/** Caret and selection context reported by the page editor for agent prompts and feedback. */
export const PageContextPayloadSchema = Struct({
  path: Str.check(Schema.makeFilter((s) => s.length < 1000)),
  context: Struct({
    line: PositiveFloor,
    endLine: PositiveFloor,
    selected: opt(Unknown),
    lineText: clamped(450),
    near: Struct({ html: clamped(4100), htmlFrom: PositiveFloor, line: PositiveFloor, column: PositiveFloor }),
  }).pipe(
    Schema.decodeTo(
      Struct({
        line: Num,
        endLine: Num,
        selected: opt(Str),
        lineText: Str,
        near: Struct({ html: Str, htmlFrom: Num, line: Num, column: Num }),
      }),
      map(
        (c) => ({
          line: c.line,
          endLine: c.endLine,
          ...(typeof c.selected == "string" ? { selected: c.selected.slice(0, 4100) } : {}),
          lineText: c.lineText,
          near: c.near,
        }),
        (c) => c
      )
    )
  ),
});
export type PageContext = (typeof PageContextPayloadSchema.Type)["context"];

const UploadItemOut = Struct({ file: Schema.instanceOf(File), path: Str, noPlace: opt(Str) });
export type PageUploadFile = typeof UploadItemOut.Type;

const decodeUploadItemOpt = Schema.decodeUnknownOption(
  Struct({ file: Schema.instanceOf(File), path: clamped(500), noPlace: opt(Unknown) }).pipe(
    Schema.decodeTo(
      UploadItemOut,
      map(
        (item) => ({
          file: item.file,
          path: item.path,
          ...(typeof item.noPlace == "string" ? { noPlace: item.noPlace.slice(0, 300) } : {}),
        }),
        (item) => item
      )
    )
  )
);

const decodeUploadFields = (m: {
  readonly files?: unknown;
  readonly point?: unknown;
}): { readonly files: PageUploadFile[]; readonly point?: { readonly x: number; readonly y: number } } => {
  const files: PageUploadFile[] = [];
  for (const raw of (Array.isArray(m.files) ? m.files : []).slice(0, 50)) {
    const parsed = decodeUploadItemOpt(raw);
    if (parsed._tag == "Some") files.push(parsed.value);
  }
  const at = isObj(m.point) ? m.point : null;
  const point = at && isFiniteNum(at.x) && isFiniteNum(at.y) ? { x: Math.round(at.x), y: Math.round(at.y) } : undefined;
  return point ? { files, point } : { files };
};

const PageUploadFilesOut = Schema.mutable(Schema.Array(UploadItemOut));
const PageUploadOut = Struct({ files: PageUploadFilesOut, point: opt(Struct({ x: Num, y: Num })) });
export const PageUploadPayloadSchema = Struct({ files: opt(Unknown), point: opt(Unknown) }).pipe(
  Schema.decodeTo(
    PageUploadOut,
    SchemaTransformation.transform({
      decode: decodeUploadFields,
      encode: (v): { readonly files?: unknown; readonly point?: unknown } => v,
    })
  )
);

const SafeHash = Str.check(Schema.makeFilter((s) => (!s || s[0] == "#") && s.length <= 1000));
const SafeGoUrl = Str.check(Schema.makeFilter((s) => /^https?:\/\//i.test(s) && !/[\x00-\x1f\x7f]/.test(s) && s.length <= 4000));
const SafeBandColor = Str.check(
  Schema.makeFilter(
    (s) => s.length <= 200 && !/[\\'"`;{}<>@\x00-\x1f\x7f]|\/\*|(?:url|image-set|image|src|cross-fade|expression|element)\s*\(/i.test(s)
  )
);
const PanDelta = FiniteNum.check(Schema.makeFilter((n) => Math.abs(n) < 5000));
const ZoomSpec = Union([Struct({ step: Literals([1, -1]) }), Struct({ by: FiniteNum.check(Schema.makeFilter((n) => n > 0.1 && n < 10)) })]);
const SeatVal = defaultUnknown(
  Literals(["below", "whole", "under"]),
  (v) => (v == "below" ? "below" : v == "whole" ? "whole" : "under"),
  "under"
);
const FilesResult = defaultUnknown(
  Literals(["skip", "restyled", "reload"]),
  (v) => (v === "skip" || v === "restyled" ? v : "reload"),
  "reload"
);
const PatchResult = defaultUnknown(Literals(["patched", "reload"]), (v) => (v === "patched" ? "patched" : "reload"), "reload");
const CanvasVal = defaultUnknown(
  Schema.NullOr(RawRecord as unknown as Schema.Codec<PageCanvas>),
  (v) => (isObj(v) ? (v as PageCanvas) : null),
  null
);

const decodePageKeysOpt = Schema.decodeUnknownOption(PageKeysSchema);

/** Declarative Effect 4 Schema for every untrusted `FromPage` message sent by a document iframe. */
export const FromPageSchema = Union([
  Struct({ type: Literal("erga-hello"), deep: FlagTrue }),
  Struct({ type: Literal("erga-nav"), path: NavPathSchema }),
  Struct({ type: Literal("erga-head"), title: ClampedOrEmpty(300), icon: SafeIcon }),
  Struct({ type: Literal("erga-hash"), hash: SafeHash, push: FlagTrue }),
  Struct({ type: Literal("erga-go"), url: SafeGoUrl, tab: opt(Unknown) }).pipe(
    Schema.decodeTo(
      Struct({ type: Literal("erga-go"), url: Str, tab: opt(Literal("new")) }),
      map(
        (m) => ({ type: "erga-go" as const, url: m.url, ...(m.tab == "new" ? { tab: "new" as const } : {}) }),
        (m) => m
      )
    )
  ),
  Struct({ type: Literal("erga-seat"), seat: SeatVal, early: FlagTrue }),
  Struct({ type: Literal("erga-scroll"), y: opt(Unknown), sx: FiniteOrZero, sy: FiniteOrZero }).pipe(
    Schema.decodeTo(
      Struct({ type: Literal("erga-scroll"), y: Num, sx: Num, sy: Num }),
      map(
        (m) => ({
          type: "erga-scroll" as const,
          y: isFiniteNum(m.y) ? Math.max(0, Math.round(m.y)) : Math.max(0, Math.round(m.sy)),
          sx: m.sx,
          sy: m.sy,
        }),
        (m) => m
      )
    )
  ),
  Struct({ type: Literal("erga-canvas"), canvas: CanvasVal }),
  Struct({ type: Literal("erga-band"), color: SafeBandColor }),
  Struct({ type: Literal("erga-placed"), keep: Union([Str.check(Schema.isMaxLength(1000)), FiniteNum]) }),
  Struct({ type: Literal("erga-problem"), problem: PageProblemPayloadSchema.fields.problem, base: clamped(2000) }),
  Struct({ type: Literal("erga-steps"), on: FlagTrue }),
  Struct({ type: Literal("erga-save"), at: Literals(["saved", "saving", "error"]) }),
  Struct({ type: Literal("erga-reload"), reason: ClampedOrEmpty(120) }),
  Struct({ type: Literal("erga-key"), keys: PageKeysSchema }),
  Struct({ type: Literal("erga-press") }),
  RawRecord.check(Schema.makeFilter((r) => r.type === "erga-alert")).pipe(
    Schema.decodeTo(
      Struct({ type: Literal("erga-alert"), raw: RawRecord }),
      map(
        (raw) => ({ type: "erga-alert" as const, raw }),
        (m) => m.raw
      )
    )
  ),
  Struct({ type: Literal("erga-upload"), files: opt(Unknown), point: opt(Unknown) }).pipe(
    Schema.decodeTo(
      Struct({ type: Literal("erga-upload"), files: PageUploadFilesOut, point: opt(Struct({ x: Num, y: Num })) }),
      SchemaTransformation.transform({
        decode: (m) => ({ type: "erga-upload" as const, ...decodeUploadFields(m) }),
        encode: (m): { readonly type: "erga-upload"; readonly files?: unknown; readonly point?: unknown } => m,
      })
    )
  ),
  Struct({ type: Literal("erga-uploads-ask") }),
  Struct({ type: Literal("erga-upload-act"), path: clamped(500), action: clamped(20) }),
  Struct({ type: Literal("erga-pointer"), x: FiniteNum, y: FiniteNum, tap: FlagTrue }),
  Struct({ type: Literal("erga-activity"), kind: Literals(["focus", "key", "edit"]), keys: opt(Unknown) }).pipe(
    Schema.decodeTo(
      Struct({
        type: Literal("erga-activity"),
        kind: Literals(["focus", "key", "edit"]),
        keys: opt(Struct({ key: Str, metaKey: Bool, ctrlKey: Bool, shiftKey: Bool, altKey: Bool })),
      }),
      SchemaTransformation.transform({
        decode: (m) => {
          const keys = m.kind == "key" ? decodePageKeysOpt(m.keys) : null;
          return { type: "erga-activity" as const, kind: m.kind, ...(keys?._tag == "Some" ? { keys: keys.value } : {}) };
        },
        encode: (m): { readonly type: "erga-activity"; readonly kind: "focus" | "key" | "edit"; readonly keys?: unknown } => m,
      })
    )
  ),
  Struct({ type: Literal("erga-context"), path: PageContextPayloadSchema.fields.path, context: PageContextPayloadSchema.fields.context }),
  Struct({
    type: Literal("erga-typed"),
    text: Str.check(Schema.isMinLength(1)).pipe(
      Schema.decodeTo(
        Str,
        map(
          (s) => s.slice(0, 200),
          (s) => s
        )
      )
    ),
  }),
  Struct({ type: Literal("erga-open"), path: Str.check(Schema.makeFilter((s) => s.length < 1000)) }),
  Struct({ type: Literal("erga-pan"), dx: PanDelta, dy: PanDelta }),
  Struct({ type: Literal("erga-zooms"), on: FlagTrue }),
  Struct({ type: Literal("erga-zoom-key"), dir: Literals([1, -1, "reset"]) }),
  Struct({ type: Literal("erga-zoom"), zoom: ZoomSpec, x: opt(Unknown), y: opt(Unknown) }).pipe(
    Schema.decodeTo(
      Struct({ type: Literal("erga-zoom"), zoom: ZoomSpec, x: opt(Num), y: opt(Num) }),
      map(
        (m) => ({ type: "erga-zoom" as const, zoom: m.zoom, ...(isFiniteNum(m.x) && isFiniteNum(m.y) ? { x: m.x, y: m.y } : {}) }),
        (m) => m
      )
    )
  ),
  Struct({ type: Literal("erga-full"), on: Bool }),
  Struct({ type: Literal("erga-full-ask") }),
  Struct({ type: Literal("erga-edit-key") }),
  Struct({ type: Literal("erga-quick-search") }),
  Struct({ type: Literal("erga-commenting") }),
  RawRecord.check(Schema.makeFilter((r) => r.type === "erga-comment-box")).pipe(
    Schema.decodeTo(
      Struct({ type: Literal("erga-comment-box"), raw: RawRecord }),
      map(
        (raw) => ({ type: "erga-comment-box" as const, raw }),
        (m) => m.raw
      )
    )
  ),
  RawRecord.check(
    Schema.makeFilter((r) => r.type === "erga-llm" && isFiniteNum(r.id) && (r.op === "status" || r.op === "ask" || r.op === "sign-in"))
  ).pipe(
    Schema.decodeTo(
      Struct({ type: Literal("erga-llm"), id: Num, op: Literals(["status", "ask", "sign-in"]), raw: RawRecord }),
      map(
        (raw) => ({ type: "erga-llm" as const, id: raw.id as number, op: raw.op as "status" | "ask" | "sign-in", raw }),
        (m) => m.raw
      )
    )
  ),
  Struct({ type: Literal("erga-lived"), id: FiniteNum, result: defaultUnknown(Unknown, (v) => v, undefined) }),
  Struct({ type: Literal("erga-files-done"), id: FiniteNum, result: FilesResult }),
  Struct({ type: Literal("erga-patch-done"), id: FiniteNum, result: PatchResult }),
  Struct({ type: Literal("erga-refused") }),
]);

/** Untrusted messages sent from a document iframe to the viewer/editor shell. */
export type FromPage = typeof FromPageSchema.Type;

const decodeNavOpt = Schema.decodeUnknownOption(NavPathSchema);
const decodeProblemOpt = Schema.decodeUnknownOption(PageProblemPayloadSchema);
const decodeContextOpt = Schema.decodeUnknownOption(PageContextPayloadSchema);
const decodeUploadOpt = Schema.decodeUnknownOption(PageUploadPayloadSchema);
const decodeFromPageOpt = Schema.decodeUnknownOption(FromPageSchema);
const decodeFromPageEff = Schema.decodeUnknownEffect(FromPageSchema);

/** Validates an `erga-nav` path sent by the frame: "" (root page) or a clean document-relative .html path, else null. */
export function validNavPath(path: unknown): string | null {
  const res = decodeNavOpt(path);
  return res._tag == "Some" ? res.value : null;
}

/** Decodes keyboard shortcut fields sent by an untrusted frame, or null. */
export function decodePageKeys(sent: unknown): PageKeys | null {
  const res = decodePageKeysOpt(sent);
  return res._tag == "Some" ? res.value : null;
}

/** Decodes an untrusted `erga-problem` payload, or null. */
export function decodePageProblem(m: Record<string, unknown>): { problem: PageProblem; base: string } | null {
  const res = decodeProblemOpt(m);
  return res._tag == "Some" ? { problem: res.value.problem, base: res.value.base } : null;
}

/** Decodes an untrusted `erga-context` payload, or null. */
export function decodePageContext(m: Record<string, unknown>): { path: string; context: PageContext } | null {
  const res = decodeContextOpt(m);
  return res._tag == "Some" ? { path: res.value.path, context: res.value.context } : null;
}

/** Decodes an untrusted `erga-upload` payload (up to 50 File items + optional finite drop point). */
export function decodePageUpload(m: Record<string, unknown>): { files: PageUploadFile[]; point?: { x: number; y: number } } {
  const res = decodeUploadOpt(m);
  return res._tag == "Some" ? { files: [...res.value.files], ...(res.value.point ? { point: res.value.point } : {}) } : { files: [] };
}

/**
 * Validates and decodes one untrusted `MessageEvent.data` payload from a document frame into a typed `FromPage`
 * message as an Effect, failing with typed `InvalidPageMessage`.
 */
export function decodeFromPageEffect(raw: unknown): Effect.Effect<FromPage, InvalidPageMessage> {
  return decodeFromPageEff(raw).pipe(Effect.mapError((err) => new InvalidPageMessage({ reason: String(err), raw })));
}

/**
 * Validates and decodes one untrusted `MessageEvent.data` payload from a document frame into a typed `FromPage`
 * message, or returns null when the type is unknown or any required field fails validation.
 */
export function decodeFromPage(raw: unknown): FromPage | null {
  const res = decodeFromPageOpt(raw);
  return res._tag == "Some" ? res.value : null;
}
