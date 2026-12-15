// Pure page-editor and template detection, shared across document/, server/, agents/, and bridge/.
// Erga's text editor is opt-out: every HTML page loads it unless a script suppresses it via
// ergaEditor.register() (without { text: true }) or imports one of the opt-out shared engines
// (/erga/canvas/canvas.js, /erga/scene/scene.js, /erga/animation/player.js, /erga/sheet.js, /erga/typeset.js).

export const TEMPLATE_IDS = [
  "page",
  "project",
  "slides",
  "canvas-slides",
  "design-board",
  "scene",
  "canvas",
  "animation",
  "spreadsheet",
  "typst",
] as const;

export type TemplateId = (typeof TEMPLATE_IDS)[number];

const KNOWN_TEMPLATES = new Set<string>(TEMPLATE_IDS);

/** Templates whose shared engine calls ergaEditor.register() to suppress Erga's text editor. */
const NON_TEXT_TEMPLATES = new Set<TemplateId>(["scene", "canvas", "animation", "spreadsheet", "typst"]);

/** Script-backed templates whose signature in index.html must remain present to keep their template guide. */
const SCRIPT_TEMPLATES = new Set<TemplateId>([
  "slides",
  "canvas-slides",
  "design-board",
  "scene",
  "canvas",
  "animation",
  "spreadsheet",
  "typst",
]);

const knownTemplateId = (id: string | null | undefined): TemplateId | null => (id && KNOWN_TEMPLATES.has(id) ? (id as TemplateId) : null);

const SCRIPT_TAG = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const SRC_ATTR = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const TYPE_ATTR = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const JS_SCRIPT_TYPES = new Set(["", "module", "text/javascript", "application/javascript", "text/ecmascript", "application/ecmascript"]);
const MODULE_IMPORT = /\bimport\s+(?:[\s\S]*?\s+from\s+)?(?:"([^"]+)"|'([^']+)')|\bimport\s*\(\s*(?:"([^"]+)"|'([^']+)')\s*\)/g;

/** Removes HTML comments outside <script> tags so commented-out markup never triggers detection. */
function stripHtmlComments(html: string): string {
  return html.replace(/<script\b[\s\S]*?<\/script>|<!--[\s\S]*?(?:-->|$)/gi, (m) => (m.startsWith("<!--") ? "" : m));
}

/** Strips single-line and block JS comments from inline script code. */
function stripJsComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\/|(^|[^:\\])\/\/[^\n]*/g, (_m, lead: string | undefined) => lead ?? "");
}

/** Returns all script URLs (external `src` and inline ES module imports) and inline script bodies in `html`. */
function scriptsOf(html: string): { srcs: string[]; inline: string[] } {
  const clean = stripHtmlComments(html);
  const srcs: string[] = [];
  const inline: string[] = [];
  for (const m of clean.matchAll(SCRIPT_TAG)) {
    const attrs = m[1] ?? "";
    const body = m[2] ?? "";
    const srcMatch = SRC_ATTR.exec(attrs);
    const src = srcMatch ? (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? "") : "";
    if (src) srcs.push(src);
    else if (body.trim()) {
      const typeMatch = TYPE_ATTR.exec(attrs);
      const rawType = (typeMatch ? (typeMatch[1] ?? typeMatch[2] ?? typeMatch[3] ?? "") : "").split(";")[0].trim().toLowerCase();
      if (!JS_SCRIPT_TYPES.has(rawType)) continue;
      inline.push(body);
      for (const imp of stripJsComments(body).matchAll(MODULE_IMPORT)) {
        const spec = imp[1] ?? imp[2] ?? imp[3] ?? imp[4];
        if (spec) srcs.push(spec);
      }
    }
  }
  return { srcs, inline };
}

const hasScript = (srcs: readonly string[], suffix: string) =>
  srcs.some((s) => {
    const bare = s.split(/[?#]/)[0];
    return bare == suffix || bare.endsWith(suffix);
  });

/**
 * Whether an HTML page loads Erga's text editor (opt-out: true unless suppressed).
 * Mirrors page-runtime/inline/page-editing-api.ts: window.__ergaText = () => !own || text.
 */
export function pageUsesTextEditor(html: string): boolean {
  const { srcs, inline } = scriptsOf(html);
  let own = false;
  let text = false;
  if (hasScript(srcs, "/erga/text.js") || hasScript(srcs, "/erga/deck/slides.js")) text = true;
  if (
    hasScript(srcs, "/erga/deck/slides.js") ||
    hasScript(srcs, "/erga/canvas/canvas.js") ||
    hasScript(srcs, "/erga/scene/scene.js") ||
    hasScript(srcs, "/erga/animation/player.js") ||
    hasScript(srcs, "/erga/sheet.js") ||
    hasScript(srcs, "/erga/typeset.js")
  ) {
    own = true;
  }
  for (const raw of inline) {
    const code = stripJsComments(raw);
    for (const m of code.matchAll(/\bergaEditor\s*(?:\?\.|\.)\s*register\s*\(([^)]*)\)/g)) {
      own = true;
      const arg = (m[1] ?? "").trim();
      if (/\btext\s*:\s*true\b/.test(arg)) text = true;
    }
  }
  return !own || text;
}

/**
 * Identifies a template from a page's HTML when no template id is stored (older docs, uploads, `cp` copies)
 * or verifies that a stored template's engine/structure is still present.
 */
function fingerprintTemplate(html: string): TemplateId | null {
  const clean = stripHtmlComments(html);
  const { srcs } = scriptsOf(clean);
  if (hasScript(srcs, "/erga/deck/slides.js")) return "slides";
  if (hasScript(srcs, "/erga/talk/talk.js")) return "canvas-slides";
  if (hasScript(srcs, "/erga/board/board.js")) return "design-board";
  if (hasScript(srcs, "/erga/scene/scene.js")) return "scene";
  if (hasScript(srcs, "/erga/canvas/canvas.js")) return "canvas";
  if (hasScript(srcs, "/erga/animation/player.js")) return "animation";
  if (hasScript(srcs, "/erga/sheet.js")) return "spreadsheet";
  if (hasScript(srcs, "/erga/typeset.js") || /\bdata-typeset\s*=/i.test(clean)) return "typst";
  if (/<main\b[^>]*\bclass\s*=\s*(?:"[^"]*\berga-prose\b[^"]*"|'[^']*\berga-prose\b[^']*')/i.test(clean)) return "page";
  if (
    /<main\b[^>]*\bclass\s*=\s*(?:"[^"]*\bpage\b[^"]*"|'[^']*\bpage\b[^']*')/i.test(clean) &&
    /<nav\b/i.test(clean) &&
    /\baria-current\s*=\s*(?:"page"|'page')/i.test(clean)
  ) {
    return "project";
  }
  return null;
}

export interface ResolvedPageKind {
  readonly template: TemplateId | null;
  readonly textEditor: boolean;
}

/**
 * Resolves the effective template and text-editor mode for a document page.
 * - Uses stored `template` when present and consistent with `html` (dropping stale template guides on rewritten pages).
 * - Falls back to `fingerprintTemplate(html)` for older, uploaded, or copied documents (`template == null`).
 * - Always derives `textEditor` from `pageUsesTextEditor(html)` when HTML is available.
 */
export function resolvePageKind(storedTemplate: string | null | undefined, html: string | null | undefined): ResolvedPageKind {
  const stored = knownTemplateId(storedTemplate);
  if (html == null) {
    return {
      template: stored,
      textEditor: stored == null ? true : !NON_TEXT_TEMPLATES.has(stored),
    };
  }
  const textEditor = pageUsesTextEditor(html);
  const detected = fingerprintTemplate(html);
  if (!stored) return { template: detected, textEditor };
  if (SCRIPT_TEMPLATES.has(stored)) return { template: detected, textEditor };
  // Starter text templates ("page", "project"): drop if rewritten to another script template or an opt-out app.
  if (detected && SCRIPT_TEMPLATES.has(detected)) return { template: detected, textEditor };
  if (!textEditor) return { template: null, textEditor };
  return { template: stored, textEditor };
}
