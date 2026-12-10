#!/usr/bin/env bun
// Shared Erga demo UI kit generator:
//
//   bun run build:demo-ui                     writes .build/demo-ui/erga-ui.js + fonts/
//   bun run build:demo-ui --out <plan-dir>    also copies erga-ui.js + fonts/ into <plan-dir>
//
// Bundles Erga's real chrome CSS, Inter fonts, logo/wordmark, icons, and real-markup
// component factories into a single self-contained browser script (`window.ErgaUI`)
// with a deterministic source hash so `bun run verify-demo` (L6) catches drift and
// staleness automatically. Output stays outside git (.build/ is gitignored) and is
// copied into each self-contained plan folder when drafting.

import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { MARK, WORDMARK } from "../../shared/logo/logo.ts";
import { ICONS as TREE_ICONS, STYLE as TREE_STYLE } from "../../client/pages/pages-tree-style.ts";

const ROOT = resolve(import.meta.dir, "../..");
export const DEMO_UI_OUT_DIR = join(ROOT, ".build", "demo-ui");

/** Live Erga UI source files whose contents define the demo UI kit hash. */
export const UI_SOURCE_FILES: readonly string[] = [
  "shared/logo/logo.ts",
  "client/fonts/inter.css",
  "client/inline/bars.css",
  "client/inline/viewer.css",
  "client/inline/account.css",
  "client/inline/new-doc.css",
  "client/style.css",
  "client/styles/agent.css",
  "client/styles/editor.css",
  "client/styles/glass.css",
  "client/pages/pages-tree-style.ts",
  "client/common/connect-dialog.ts",
  "client/agent/agent-picker.ts",
  "client/agent/voice.ts",
  "templates/shared/text/ui/controls.ts",
  "shared/browser/look.ts",
  "server/pages/bars.ts",
  "server/pages/agent.ts",
  "server/pages/account-menu.ts",
  "server/pages/templates.ts",
  "server/pages/viewer.ts",
];

const FONT_FILES = ["inter-latin-normal.woff2", "inter-latin-italic.woff2"] as const;

/** Deterministic 10-hex SHA-256 hash over Erga's live UI source files. */
export function computeUiSourceHash(root = ROOT): string {
  const h = createHash("sha256");
  for (const rel of UI_SOURCE_FILES) {
    h.update(`${rel}\0`)
      .update(readFileSync(join(root, rel)))
      .update("\0");
  }
  return h.digest("hex").slice(0, 10);
}

/** Extracts a template-literal string constant from a TS file, failing loudly if missing. */
function extractTemplateConst(file: string, name: string, root = ROOT): string {
  const src = readFileSync(join(root, file), "utf8");
  const re = new RegExp(`(?:export\\s+)?const\\s+${name}\\s*=\\s*\`([\\s\\S]*?)\`;`);
  const m = re.exec(src);
  if (!m) throw new Error(`Could not extract template constant "${name}" from ${file}`);
  return m[1];
}

/** Extracts a single <svg ...>...</svg> inside a named symbol from a TS file. */
function extractSvg(file: string, marker: string, root = ROOT): string {
  const src = readFileSync(join(root, file), "utf8");
  const at = src.indexOf(marker);
  if (at < 0) throw new Error(`Could not find "${marker}" in ${file}`);
  const sub = src.slice(at);
  const m = /<svg\b[\s\S]*?<\/svg>/.exec(sub);
  if (!m) throw new Error(`Could not extract <svg> after "${marker}" in ${file}`);
  return m[0];
}

/** Removes top-level @media print { ... } blocks while preserving nested braces accurately. */
function stripPrintMedia(css: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    const idx = css.indexOf("@media print", i);
    if (idx < 0) {
      out += css.slice(i);
      break;
    }
    out += css.slice(i, idx);
    const open = css.indexOf("{", idx);
    if (open < 0) break;
    let depth = 1;
    let j = open + 1;
    while (j < css.length && depth > 0) {
      if (css[j] == "{") depth++;
      else if (css[j] == "}") depth--;
      j++;
    }
    i = j;
  }
  return out;
}

/**
 * Pure adapter that transforms real Erga CSS to run inside an `.erga-vp` Shadow DOM demo
 * viewport with container queries (`container: erga-vp / inline-size; transform: translateZ(0)`).
 * Preserves every real token, cascade rule, and breakpoint while scoping document-level
 * selectors (`:root`, `html`, `body`, bare `button`/`main`/`*`) so Erga styles never leak
 * into surrounding demo controls or cards.
 */
export function adaptErgaCssForViewport(css: string): string {
  let s = css.replace(/\/\*[\s\S]*?\*\//g, "");
  s = stripPrintMedia(s);

  // Viewport width units become container-query width units so nested viewports size accurately.
  s = s.replace(/\b(\d+(?:\.\d+)?)vw\b/g, "$1cqw");

  // Responsive width breakpoints target the `.erga-vp` container rather than the outer browser window.
  s = s.replace(/@media\s*\(max-width:\s*640px\)\s*,\s*\(max-height:\s*480px\)/g, "@container erga-vp (max-width: 640px)");
  s = s.replace(/@media\s*\(min-width:\s*641px\)\s*and\s*\(min-height:\s*481px\)/g, "@container erga-vp (min-width: 641px)");
  s = s.replace(/@media\s*\(\s*((?:max|min)-width:\s*[^)]+)\)/g, "@container erga-vp ($1)");

  // Map document/host root selectors onto `.erga-vp`.
  s = s.replace(/:root,\s*:host\b/g, ".erga-vp");
  s = s.replace(/html\.page-white,\s*:host\(\.page-white\)/g, ".erga-vp.page-white");
  s = s.replace(/html\.page-dark\s+body\b/g, ".erga-vp.page-dark");
  s = s.replace(/html\.page-light\s+body\b/g, ".erga-vp.page-light");
  s = s.replace(/html:is\(\.page-light,\s*\.page-dark\)\s+body\b/g, ".erga-vp:is(.page-light, .page-dark)");
  s = s.replace(/html\.kb-open\s+body\.layout-narrow\b/g, ".erga-vp.kb-open.layout-narrow");
  s = s.replace(/:host\(\.page-dark\)/g, ".erga-vp.page-dark");
  s = s.replace(/:host\(\.page-light\)/g, ".erga-vp.page-light");
  s = s.replace(/:host\(\.page-white\)/g, ".erga-vp.page-white");
  s = s.replace(/:host\b/g, ".erga-vp");
  s = s.replace(/:root\b/g, ".erga-vp");
  s = s.replace(/(?<![.\w-])html(?=[.:\s,{>~+]|$)/g, ".erga-vp");
  s = s.replace(/(?<![.\w-])body(?=[.:\s,{>~+]|$)/g, ".erga-vp");

  // Scope bare page-reset rules from style.css / viewer.css with :where(.erga-vp) so they never leak
  // outside `.erga-vp` AND keep the exact original CSS specificity (0,0,1) of live Erga.
  s = s.replace(
    /(^|[}\n]\s*)\*,\s*\*::before,\s*\*::after\s*\{/g,
    "$1:where(.erga-vp) *, :where(.erga-vp) *::before, :where(.erga-vp) *::after {"
  );
  s = s.replace(/(^|[}\n]\s*)::selection\s*\{/g, "$1:where(.erga-vp) ::selection {");
  s = s.replace(/(^|[}\n]\s*)main\s*\{\s*min-height:\s*100vh;\s*\}/g, "$1");
  s = s.replace(/(^|[}\n]\s*)button\s*\{/g, "$1:where(.erga-vp) button {");

  // Deduplicate accidental `.erga-vp .erga-vp` from comma-separated host/html pairs.
  s = s.replace(/\.erga-vp\s+\.erga-vp\b/g, ".erga-vp");

  return s.replace(/\n{3,}/g, "\n\n").trim();
}

/** Collects and adapts all real Erga chrome stylesheets in Erga's live load order. */
export function buildAdaptedViewportCss(root = ROOT): string {
  const sheetPaths = [
    "client/style.css",
    "client/styles/agent.css",
    "client/inline/new-doc.css",
    "client/inline/bars.css",
    "client/inline/account.css",
    "client/inline/viewer.css",
    "client/styles/editor.css",
    "client/styles/glass.css",
  ];
  const raw = [...sheetPaths.map((p) => readFileSync(join(root, p), "utf8")), TREE_STYLE].join("\n\n");
  const adapted = adaptErgaCssForViewport(raw);
  const vpBase = `
/* Demo viewport container: captures position: fixed descendants and drives @container breakpoints. */
.erga-vp {
  position: relative;
  container: erga-vp / inline-size;
  transform: translateZ(0);
  overflow: hidden;
  min-height: 0;
  margin: 0;
  background: var(--band, var(--bg));
  color: var(--fg);
  font-family: var(--font-text);
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  font-feature-settings: "cv11";
  box-sizing: border-box;
}
.erga-vp.no-motion, .erga-vp.no-motion *, .erga-vp.no-motion::before { transition: none !important; animation: none !important; }
@container erga-vp (min-width: 760px) {
  .erga-vp.agent-open:not(.layout-narrow):not(.agent-right) { --frame-l: calc(var(--agent-left) + var(--agent-w) + 16px); }
  .erga-vp.agent-open.agent-right:not(.layout-narrow) { --frame-r: calc(var(--agent-left) + var(--agent-w) + 16px); }
}
.erga-vp [data-erga-inline="true"] { position: relative !important; top: auto !important; left: auto !important; right: auto !important; bottom: auto !important; }
.erga-vp .agent[data-erga-inline="true"] { width: var(--agent-w, 340px); height: var(--agent-h, 420px); }
`;
  return `${adapted}\n${vpBase}`;
}

/**
 * Extracts verbatim shadow-DOM CSS for controls.ts (style bar) and connect-dialog.ts. The style bar's CSS names the
 * parts of the look that the editor's other parts share (shared/browser/look.ts: LOOK, CARD, NOTE, APPEAR).
 */
export function extractComponentStyles(root = ROOT): { styleBarCss: string; connectDialogCss: string } {
  const styleBarCss = extractTemplateConst("templates/shared/text/ui/controls.ts", "STYLE", root)
    .replace(/\$\{(LOOK|CARD|NOTE|APPEAR)\}/g, (_, name: string) => extractTemplateConst("shared/browser/look.ts", name, root))
    .replace(/\b(\d+(?:\.\d+)?)vw\b/g, "$1cqw")
    .trim();
  const connectDialogCss = extractTemplateConst("client/common/connect-dialog.ts", "CSS", root)
    .replace(/\b(\d+(?:\.\d+)?)vw\b/g, "$1cqw")
    .trim();
  return { styleBarCss, connectDialogCss };
}

/** Extracts Erga's real SVG icons from live source files. */
export function extractErgaIcons(root = ROOT): Record<string, string> {
  const editGroup = extractTemplateConst("server/pages/bars.ts", "EDIT_GROUP", root);
  const shareSvg = /id="btn-share"[\s\S]*?(<svg\b[\s\S]*?<\/svg>)/.exec(editGroup)?.[1];
  const settingsSvg = /id="btn-settings"[\s\S]*?(<svg\b[\s\S]*?<\/svg>)/.exec(editGroup)?.[1];
  if (!shareSvg || !settingsSvg) throw new Error("Could not extract share/settings icons from server/pages/bars.ts");

  const controlsSrc = readFileSync(join(root, "templates/shared/text/ui/controls.ts"), "utf8");
  const iconVal = (key: string) => {
    const m = new RegExp(`\\b${key}:\\s*(?:\\n\\s*)?'([^']+)'`).exec(controlsSrc);
    if (!m) throw new Error(`Could not extract ICON.${key} from templates/shared/text/ui/controls.ts`);
    return `<svg viewBox="0 0 24 24" aria-hidden="true">${m[1]}</svg>`;
  };

  return {
    wordmark: WORDMARK,
    mark: MARK,
    new: extractSvg("server/pages/templates.ts", "export const PLUS", root),
    full: extractSvg("server/pages/bars.ts", "export const FULL_BUTTON", root),
    share: shareSvg,
    settings: settingsSvg,
    edit: extractSvg("server/pages/viewer.ts", "export const editButton", root),
    agentShare: extractSvg("server/pages/bars.ts", "export const AGENT_ICON", root),
    docs: extractSvg("server/pages/bars.ts", "export const documentsButton", root),
    home: extractSvg("server/pages/bars.ts", "export const homeButton", root),
    person: extractSvg("server/pages/account-menu.ts", "const PERSON", root),
    caret: `<svg class="erga-caret" viewBox="0 0 24 24" aria-hidden="true"><path d="m8 10 4 4 4-4"/></svg>`,
    navCaret: `<svg class="nav-caret" viewBox="0 0 24 24" aria-hidden="true"><path d="m8 10 4 4 4-4"/></svg>`,
    voice: extractSvg("client/agent/voice.ts", "const WAVE_ICON", root),
    undo: extractSvg("server/pages/agent.ts", 'id="agent-undo"', root),
    redo: extractSvg("server/pages/agent.ts", 'id="agent-redo"', root),
    reset: extractSvg("server/pages/agent.ts", 'id="agent-reset"', root),
    collapse: extractSvg("server/pages/agent.ts", 'id="agent-close"', root),
    tick: extractSvg("client/agent/agent-picker.ts", "const TICK", root),
    plusSmall: extractSvg("client/agent/agent-picker.ts", "const PLUS", root),
    unplug: extractSvg("client/agent/agent-picker.ts", "const UNPLUG", root),
    closeSmall: extractSvg("client/common/connect-dialog.ts", "const CLOSE", root),
    chevronSmall: extractSvg("client/common/connect-dialog.ts", "const CHEVRON", root),
    code: iconVal("code"),
    link: iconVal("link"),
    clear: iconVal("clear"),
    comment: iconVal("comment"),
    down: `<svg viewBox="0 0 24 24" aria-hidden="true" class="chev"><path d="m6 9.5 6 6 6-6" stroke-width="2.4"/></svg>`,
    ...TREE_ICONS,
  };
}

/** Generates the self-contained browser script `erga-ui.js` exposing `window.ErgaUI`. */
export function generateDemoUiScript(root = ROOT): { code: string; hash: string } {
  const hash = computeUiSourceHash(root);
  const css = buildAdaptedViewportCss(root);
  const { styleBarCss, connectDialogCss } = extractComponentStyles(root);
  const icons = extractErgaIcons(root);
  const saveMarkSvg = extractSvg("server/pages/bars.ts", "const SAVE_MARK", root);

  const payload = JSON.stringify({ hash, css, styleBarCss, connectDialogCss, icons, saveMarkSvg });

  const code = `// Generated by \`bun run build:demo-ui\` from Erga's live UI sources (hash: ${hash}).
// Do not hand-edit. Re-run \`bun run build:demo-ui --out <plan-dir>\` when Erga's UI changes.
(function (global) {
  "use strict";
  var DATA = ${payload};
  var SCRIPT_BASE = (function () {
    try {
      var cur = document.currentScript && document.currentScript.src;
      if (cur) return new URL("./fonts/", cur).href;
    } catch (_) {}
    return "fonts/";
  })();

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function elFromHtml(html) {
    var t = document.createElement("template");
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  }

  function applyCommon(el, kind, opts) {
    el.setAttribute("data-erga-ui", kind);
    if (opts && opts.planned) {
      el.setAttribute("data-planned-ui", typeof opts.planned === "string" ? opts.planned : kind);
    }
    if (opts && opts.inline) el.setAttribute("data-erga-inline", "true");
    return el;
  }

  function ensureFonts(fontBase) {
    if (typeof document === "undefined" || !document.head) return;
    if (document.getElementById("erga-ui-fonts")) return;
    var base = fontBase != null ? String(fontBase) : SCRIPT_BASE;
    if (base && !base.endsWith("/")) base += "/";
    var range = "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD";
    var st = document.createElement("style");
    st.id = "erga-ui-fonts";
    st.textContent =
      '@font-face{font-family:"Erga Inter";font-style:normal;font-weight:400 700;font-display:swap;src:url("' + base + 'inter-latin-normal.woff2") format("woff2");unicode-range:' + range + ';}\\n' +
      '@font-face{font-family:"Erga Inter";font-style:italic;font-weight:400 700;font-display:swap;src:url("' + base + 'inter-latin-italic.woff2") format("woff2");unicode-range:' + range + ';}';
    document.head.appendChild(st);
  }

  function mountStyles(root, opts) {
    ensureFonts(opts && opts.fontBase);
    var target = root && root.nodeType === 9 ? root.head : root;
    if (!target) return null;
    var existing = target.querySelector && target.querySelector('style[data-erga-ui-hash]');
    if (existing) return existing;
    var st = document.createElement("style");
    st.setAttribute("data-erga-ui-hash", DATA.hash);
    st.textContent = DATA.css;
    target.insertBefore(st, target.firstChild);
    return st;
  }

  function viewport(opts) {
    var o = opts || {};
    var vp = document.createElement("div");
    vp.className = "erga-vp";
    if (o.canFull !== false) vp.classList.add("erga-can-full");
    if (o.editing) vp.classList.add("erga-editing", "erga-editor-ready");
    if (o.agentOpen) vp.classList.add("agent-open");
    if (o.agentRight) vp.classList.add("agent-right");
    if (o.layoutNarrow) vp.classList.add("layout-narrow");
    if (o.noMotion) vp.classList.add("no-motion");
    if (o.width != null) vp.style.width = typeof o.width === "number" ? o.width + "px" : String(o.width);
    if (o.height != null) vp.style.height = typeof o.height === "number" ? o.height + "px" : String(o.height);
    if (o.band) vp.style.setProperty("--band", String(o.band));
    if (o.planned) vp.setAttribute("data-planned-ui", typeof o.planned === "string" ? o.planned : "viewport");

    var applyTheme = function (mode) {
      var dark = mode === "dark";
      vp.classList.toggle("page-dark", dark);
      vp.classList.toggle("page-light", !dark);
      vp.classList.toggle("page-white", !dark && o.pageWhite !== false);
      vp.setAttribute("data-theme", dark ? "dark" : "light");
    };

    var mq = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
    var mode = o.theme || "auto";
    if (mode === "auto" && mq) {
      applyTheme(mq.matches ? "dark" : "light");
      var onChange = function () { if (vp.dataset.ergaThemeMode === "auto") applyTheme(mq.matches ? "dark" : "light"); };
      vp.dataset.ergaThemeMode = "auto";
      if (mq.addEventListener) mq.addEventListener("change", onChange);
    } else {
      vp.dataset.ergaThemeMode = mode;
      applyTheme(mode === "dark" ? "dark" : "light");
    }

    vp.setTheme = function (next) {
      vp.dataset.ergaThemeMode = next || "auto";
      if (next === "auto" && mq) applyTheme(mq.matches ? "dark" : "light");
      else applyTheme(next === "dark" ? "dark" : "light");
    };
    return vp;
  }

  function breadcrumbs(opts) {
    var o = opts || {};
    var editor = !!o.editor;
    var crumbs = Array.isArray(o.crumbs) ? o.crumbs : ["Documents"];
    var hasTitle = o.title != null && o.title !== "";
    var sep = '<span class="erga-sep" aria-hidden="true">›</span>';
    var steps = [];
    for (var i = 0; i < crumbs.length; i++) {
      var c = typeof crumbs[i] === "string" ? { label: crumbs[i] } : crumbs[i];
      var cls = "erga-crumb" + (editor && i === 0 ? " nav-back" : "");
      steps.push(sep + '<a class="' + cls + '" href="' + esc(c.href || "#") + '"' + (editor && i === 0 ? ' id="nav-back"' : "") + ">" + (editor && i === 0 ? "<span>" + esc(c.label) + "</span>" : esc(c.label)) + "</a>");
    }
    if (hasTitle) {
      var here = o.tree
        ? '<button type="button" class="erga-here erga-tree-btn" aria-expanded="' + (o.treeOpen ? "true" : "false") + '" aria-controls="erga-tree" aria-label="' + esc(o.title) + ': its pages"><span>' + esc(o.title) + "</span>" + DATA.icons.caret + "</button>"
        : '<span class="erga-here" aria-current="page"><span>' + esc(o.title) + "</span></span>";
      steps.push(sep + here);
    }
    var editorTitle = editor
      ? '<button type="button" class="nav-title" id="doc-title" aria-haspopup="dialog" aria-expanded="' + (o.treeOpen ? "true" : "false") + '" aria-controls="pages"' + (hasTitle ? "" : " hidden") + '><span id="doc-title-text">' + esc(o.title || "") + "</span>" + DATA.icons.navCaret + "</button>"
      : "";
    var navCls = "erga-crumbs erga-bar erga-bar-l" + (editor ? " chrome chrome-nav" : "") + (o.tight ? " tight" : "");
    var brandCls = "erga-brand" + (editor ? " nav-brand" : "");
    var html =
      '<nav class="' + navCls + '" aria-label="Breadcrumbs">' +
      '<a class="' + brandCls + '" href="#documents" draggable="false"><span>' + DATA.icons.wordmark + "</span></a>" +
      steps.join("") + editorTitle + "</nav>";
    return applyCommon(elFromHtml(html), "breadcrumbs", o);
  }

  function accountMarkup(acc, opts) {
    var o = opts || {};
    var openAttr = o.open ? "" : " hidden";
    var exp = o.open ? "true" : "false";
    if (!acc) {
      return (
        '<div class="erga-account" data-erga-account="out">' +
        '<button type="button" class="erga-account-btn erga-account-out" aria-label="Sign in" data-tip="Sign in" aria-haspopup="true" aria-expanded="' + exp + '">' + DATA.icons.person + "</button>" +
        '<div class="erga-account-menu"' + openAttr + '><a class="erga-account-sign-in" href="#sign-in">Sign in</a></div></div>'
      );
    }
    var name = acc.name || "Ada";
    var login = acc.login || "ada@example.com";
    var initial = (name.trim()[0] || login[0] || "?").toUpperCase();
    var color = acc.color || "#e5730b";
    return (
      '<div class="erga-account" data-erga-account="in">' +
      '<button type="button" class="erga-account-btn" style="--c: ' + esc(color) + '" aria-label="You (' + esc(name) + ')" data-tip="' + esc(name) + '" aria-haspopup="true" aria-expanded="' + exp + '"><span aria-hidden="true">' + esc(initial) + "</span></button>" +
      '<div class="erga-account-menu"' + openAttr + ">" +
      '<p class="erga-account-who"><b>' + esc(name) + "</b>" + (name.toLowerCase() !== login.toLowerCase() ? "<span>" + esc(login) + "</span>" : "") + "</p>" +
      '<a href="#go" class="erga-account-go">Go to…<kbd>⌘K</kbd></a>' +
      '<a href="#documents">Documents</a><a href="#settings">Settings</a>' +
      (acc.admin ? '<a href="#admin">Admin settings</a>' : "") +
      (acc.feedback ? '<a href="#feedback">Send feedback</a>' : "") +
      '<a href="#logout">Sign out</a></div></div>'
    );
  }

  function accountMenu(opts) {
    var o = opts || {};
    var acc = o.signedOut ? null : { name: o.name || "Ada", login: o.login || "ada@example.com", color: o.color || "#e5730b", admin: !!o.admin, feedback: !!o.feedback };
    return applyCommon(elFromHtml(accountMarkup(acc, { open: !!o.open })), "account-menu", o);
  }

  function quickBar(opts) {
    var o = opts || {};
    var editing = !!o.editing;
    var list = Array.isArray(o.actions) ? o.actions : ["new", "full", "edit", "agentShare", "docs"];
    var btnHtml = function (name) {
      if (name === "new") return '<button type="button" class="erga-view-button icon-btn erga-new-btn" id="btn-new" aria-label="New document" data-tip="New document" aria-haspopup="menu" aria-expanded="false">' + DATA.icons.new + "</button>";
      if (name === "full") return '<button type="button" class="erga-view-button icon-btn erga-full-button" id="btn-full" aria-label="Full screen" data-tip="Full screen">' + DATA.icons.full + "</button>";
      if (name === "edit") return '<a href="#edit" class="erga-view-button icon-btn erga-edit-button" id="btn-edit" aria-label="Edit" aria-pressed="' + (editing ? "true" : "false") + '" data-tip="Edit  ⌘⇧E">' + DATA.icons.edit + "</a>";
      if (name === "agentShare") return '<button type="button" class="erga-view-button icon-btn erga-agent-share" id="btn-agent-share" aria-label="Connect an agent" data-tip="Connect an agent">' + DATA.icons.agentShare + "</button>";
      if (name === "docs") return '<a href="#documents" class="erga-view-button icon-btn erga-documents-button" id="btn-documents" draggable="false" aria-label="Documents" data-tip="Documents">' + DATA.icons.docs + "</a>";
      if (name === "home") return '<a href="#home" class="erga-view-button icon-btn erga-home-button" draggable="false" aria-label="Home page" data-tip="Home page">' + DATA.icons.home + "</a>";
      return "";
    };
    var editGroup = editing
      ? '<div class="edit-group settled" id="edit-group"><div class="edit-group-inner">' +
        '<button type="button" class="icon-btn" id="btn-share" aria-label="Share this page" data-tip="Share">' + DATA.icons.share + "</button>" +
        '<button type="button" class="icon-btn" id="btn-settings" aria-label="Document settings" data-tip="Document settings">' + DATA.icons.settings + "</button>" +
        "</div></div>"
      : "";
    var actions = "";
    for (var i = 0; i < list.length; i++) {
      if (list[i] === "edit" && editGroup) actions += editGroup;
      actions += btnHtml(list[i]);
    }
    var saveState = o.saveState || (editing ? "gone" : null);
    var saveHtml = saveState
      ? '<div class="save-state' + (saveState === "gone" ? " gone" : "") + '" id="save-state" data-at="' + esc(saveState === "gone" ? "saved" : saveState) + '"><button type="button" class="save-mark" aria-label="' + esc(saveState) + '">' + DATA.saveMarkSvg + '</button><div class="save-card" id="save-card" role="status"></div></div>'
      : "";
    var peopleHtml = "";
    if (Array.isArray(o.people) && o.people.length) {
      var faces = o.people.map(function (p) {
        var ini = ((p.name || "?").trim()[0] || "?").toUpperCase();
        return '<div class="person"><button type="button" class="avatar" style="--c:' + esc(p.color || "#3b7cf0") + '" data-tip="' + esc(p.name || "") + '">' + esc(ini) + "</button></div>";
      }).join("");
      peopleHtml = '<div class="people" id="people" aria-label="Who\\\'s here">' + faces + "</div>";
    } else if (editing) {
      peopleHtml = '<div class="people" id="people" aria-label="Who\\\'s here"></div>';
    }
    var acc = o.account === false ? null : (o.account === null ? null : (o.account || { name: "Ada", login: "ada@example.com", color: "#e5730b" }));
    var cornerHtml = o.account === false ? "" : '<div class="me-slot">' + accountMarkup(acc, { open: !!o.accountOpen }) + "</div>";
    var editorMe = editing && acc
      ? '<div class="me-slot" id="me" aria-label="You"><button type="button" class="avatar me" style="--c:' + esc(acc.color || "#e5730b") + '" aria-label="You (' + esc(acc.name || "Ada") + ')">' + esc(((acc.name || "A").trim()[0] || "A").toUpperCase()) + "</button></div>"
      : (editing ? '<div class="me-slot" id="me" aria-label="You"></div>' : "");
    var html =
      '<div class="erga-view-buttons erga-bar erga-bar-r chrome chrome-top">' +
      peopleHtml + saveHtml + '<div class="quick" id="quick"><div class="quick-inner">' + actions + "</div></div>" +
      cornerHtml + editorMe + "</div>";
    return applyCommon(elFromHtml(html), "quick-bar", o);
  }

  function agentPane(opts) {
    var o = opts || {};
    var modelLabel = o.model || "Claude Sonnet";
    var hasPicker = o.picker !== false;
    var headCls = "agent-head" + (o.local ? " is-local" : "") + (o.disconnected ? " is-disconnected" : "");
    var headBtnHtml = o.local
      ? '<span class="dot"></span><b>' + esc(modelLabel) + "</b>" + (o.disconnected ? " <i>(disconnected)</i>" : "")
      : "<b>Erga Agent</b>" + (modelLabel ? " (" + esc(modelLabel) + ")" : "");
    var modelHtml = hasPicker
      ? '<button type="button" class="model-btn" id="agent-model-btn" aria-haspopup="menu" aria-expanded="' + (o.pickerOpen ? "true" : "false") + '">' + headBtnHtml + "</button>"
      : headBtnHtml;
    var pickerMenu = "";
    if (o.pickerOpen) {
      var optsList = Array.isArray(o.pickerOptions) ? o.pickerOptions : [
        { id: "local-1", label: "Claude Code", group: "local", active: !!o.local, disconnected: !!o.disconnected, sure: !!o.confirmDisconnect },
        { id: "erga-1", label: "Claude Sonnet", group: "embedded", active: !o.local }
      ];
      var rowHtml = function (item) {
        var agent = item.group === "local";
        var verb = item.disconnected ? "Remove" : item.attached ? "Detach" : "Disconnect";
        var act = !agent ? "" : item.sure && !item.attached
          ? '<button type="button" class="dc sure">' + DATA.icons.unplug + "<span>Stop and disconnect</span></button>"
          : '<button type="button" class="dc" data-tip="' + verb + '">' + DATA.icons.unplug + "</button>";
        return '<div class="row' + (item.disconnected ? " dropped" : "") + '"><button type="button" class="pick" role="menuitemradio" aria-checked="' + (item.active ? "true" : "false") + '">' +
          (item.active ? DATA.icons.tick : '<span class="tick"></span>') +
          (agent ? '<span class="dot"></span>' : "") +
          '<span class="name">' + esc(item.label) + (item.disconnected ? " <i>(disconnected)</i>" : "") + "</span></button>" + act + "</div>";
      };
      var locals = optsList.filter(function (x) { return x.group === "local"; });
      var models = optsList.filter(function (x) { return x.group !== "local"; });
      pickerMenu =
        '<div class="agent-menu" id="agent-menu" role="menu">' +
        '<p class="grp">Connected agents</p>' + locals.map(rowHtml).join("") +
        '<div class="row add"><button type="button" class="pick" role="menuitem"><span class="tick"></span>' + DATA.icons.plusSmall + '<span class="name">Connect your agent…</span></button></div>' +
        (models.length ? '<p class="grp">Erga Agent</p>' + models.map(rowHtml).join("") : "") + "</div>";
    }
    var msgsHtml = (Array.isArray(o.messages) ? o.messages : []).map(function (m) {
      if (m.role === "user") return '<div class="msg-user">' + esc(m.text) + "</div>";
      if (m.role === "tool") return '<div class="msg-tool' + (m.running ? " running" : "") + (m.error ? " error" : "") + '"><span>' + esc(m.text) + "</span></div>";
      if (m.role === "working") return '<div class="msg-working">' + esc(m.text || "Working…") + "</div>";
      if (m.role === "error") return '<div class="msg-error">' + esc(m.text) + "</div>";
      return '<div class="msg-assistant">' + (m.html ? m.html : "<p>" + esc(m.text) + "</p>") + "</div>";
    }).join("");
    var bannerHtml = o.banner
      ? '<div class="agent-banner ' + esc(o.banner.kind || "disconnected") + '" id="agent-banner" role="status"><span class="b-dot"></span><div class="b-body"><span class="b-title">' + esc(o.banner.title || "") + '</span><span class="b-detail">' + esc(o.banner.detail || "") + '</span></div><button type="button" class="b-close" aria-label="Dismiss">×</button></div>'
      : '<div class="agent-banner" id="agent-banner" role="status" hidden></div>';
    var voiceHtml = o.voice !== false
      ? '<button type="button" id="agent-voice" class="icon-btn agent-voice" aria-label="Voice mode"' + (o.voiceState ? ' data-voice="' + esc(o.voiceState) + '"' : "") + (o.speaking ? ' data-speaking="true"' : "") + ">" + DATA.icons.voice + "</button>"
      : "";
    var fabCls = "agent-fab" + (o.busy ? " busy" : "") + (o.disconnected ? " disconnected" : "");
    var html =
      '<aside id="agent" class="agent" aria-label="Agent"><div class="agent-glass">' +
      '<button type="button" class="' + fabCls + '" id="agent-fab" aria-label="Open the agent (⌘J)" aria-expanded="' + (o.open ? "true" : "false") + '">' + DATA.icons.mark + "</button>" +
      '<div class="agent-card"' + (o.open ? "" : " inert") + ">" +
      '<div class="' + headCls + '"><span class="model" id="agent-model">' + modelHtml + "</span>" +
      '<button type="button" class="icon-btn" id="agent-reset" aria-label="New conversation" data-tip="New conversation">' + DATA.icons.reset + "</button>" +
      '<button type="button" class="icon-btn" id="agent-close" aria-label="Collapse (Esc)" data-tip="Collapse  Esc">' + DATA.icons.collapse + "</button>" +
      "</div>" + pickerMenu +
      '<div class="agent-log" id="agent-log" tabindex="-1">' + msgsHtml + "</div>" +
      bannerHtml +
      '<form class="agent-compose" id="agent-form">' +
      '<div class="agent-field" id="agent-field"><textarea id="agent-input" rows="1" placeholder="' + esc(o.placeholder || "Ask the agent…") + '" aria-label="Message the agent">' + esc(o.draft || "") + "</textarea></div>" +
      voiceHtml +
      '<button type="submit" class="agent-send" id="agent-send">Send</button>' +
      "</form></div></div></aside>";
    return applyCommon(elFromHtml(html), "agent-pane", o);
  }

  function styleBar(opts) {
    var o = opts || {};
    ensureFonts(o.fontBase);
    var host = document.createElement("erga-controls");
    host.style.display = o.inline ? "inline-block" : "contents";
    var sr = host.attachShadow({ mode: "open" });
    var active = new Set(Array.isArray(o.activeStyles) ? o.activeStyles : []);
    var typeLabel = o.blockLabel || "T";
    var inlineCss = o.inline ? ".fmt{position:relative;left:auto;top:auto;transform:none;display:inline-block;}" : "";
    var posStyle = !o.inline && (o.left != null || o.top != null)
      ? ' style="' + (o.left != null ? "left:" + (typeof o.left === "number" ? o.left + "px" : o.left) + ";" : "") + (o.top != null ? "top:" + (typeof o.top === "number" ? o.top + "px" : o.top) + ";" : "") + '"'
      : "";
    sr.innerHTML =
      '<style data-erga-ui-hash="' + DATA.hash + '">' + DATA.styleBarCss + "\\n" + inlineCss + "</style>" +
      '<div class="c' + (o.dark ? " dark" : "") + '">' +
      '<div class="card fmt' + (o.below ? " below" : "") + '" id="fmt" role="toolbar" aria-label="Text style"' + posStyle + ">" +
      '<div class="panes" id="panes"><div class="pane" id="style">' +
      '<button type="button" class="type" id="type" data-act="type" aria-label="Text type" aria-haspopup="menu" aria-expanded="false"><span id="type-sign"><span class="t">' + esc(typeLabel) + "</span></span>" + DATA.icons.down + "</button>" +
      '<span class="sep" aria-hidden="true"></span>' +
      '<button type="button" data-style="strong" aria-label="Bold" aria-pressed="' + (active.has("strong") ? "true" : "false") + '"><b>B</b></button>' +
      '<button type="button" data-style="em" aria-label="Italic" aria-pressed="' + (active.has("em") ? "true" : "false") + '"><i>I</i></button>' +
      '<button type="button" data-style="code" aria-label="Code" aria-pressed="' + (active.has("code") ? "true" : "false") + '">' + DATA.icons.code + "</button>" +
      '<span class="sep" aria-hidden="true"></span>' +
      '<button type="button" data-act="link" aria-label="Link" aria-pressed="' + (active.has("link") ? "true" : "false") + '">' + DATA.icons.link + "</button>" +
      '<span class="sep" aria-hidden="true"></span>' +
      '<button type="button" data-act="clear" aria-label="Clear formatting">' + DATA.icons.clear + "</button>" +
      '<span class="sep" aria-hidden="true"></span>' +
      '<button type="button" data-act="comment" aria-label="Comment">' + DATA.icons.comment + "</button>" +
      "</div></div></div></div>";
    return applyCommon(host, "style-bar", o);
  }

  function connectDialog(opts) {
    var o = opts || {};
    ensureFonts(o.fontBase);
    var host = document.createElement("erga-connect");
    if (o.dark) host.classList.add("dark");
    host.style.display = o.inline ? "block" : "contents";
    var sr = host.attachShadow({ mode: "open" });
    var openWay = o.way || null;
    var way = function (id, titleHtml, sub, promptText, foot) {
      var isOpen = openWay === id;
      return (
        '<section class="way' + (isOpen ? " open" : "") + '" data-way="' + id + '">' +
        '<button type="button" class="head" aria-expanded="' + (isOpen ? "true" : "false") + '"><span><b>' + titleHtml + "</b><span>" + esc(sub) + "</span></span>" + DATA.icons.chevronSmall + "</button>" +
        '<div class="detail"' + (isOpen ? "" : " hidden") + '><div class="prompt"><span class="label">Paste this into your agent</span><pre>' + esc(promptText) + '</pre><div class="foot">' + (foot || "") + '<button type="button" class="copy">Copy</button></div></div></div></section>'
      );
    };
    var inlineCss = o.inline ? "dialog{position:relative;display:block;margin:0;}" : "";
    var origin = o.origin || "https://example.com";
    var addr = o.address || "/ada/plan";
    sr.innerHTML =
      '<style data-erga-ui-hash="' + DATA.hash + '">' + DATA.connectDialogCss + "\\n" + inlineCss + "</style>" +
      "<dialog" + (o.open !== false ? " open" : "") + ' aria-labelledby="title"><div class="body">' +
      '<button class="close" type="button" aria-label="Close">' + DATA.icons.closeSmall + "</button>" +
      '<h2 id="title">Connect an agent</h2><p class="sub">Copy a prompt and paste it into your agent.</p><div class="ways">' +
      way("bridge", "Use the Erga Bridge <i>(Recommended)</i>", "Work with your agent directly in Erga's agent pane.", "Connect to this Erga document with the Erga Bridge:\\ncurl -fsSL " + origin + "/bridge/install.sh | sh\\nerga-bridge connect " + origin + addr, o.waiting ? '<span class="wait"><i></i>Waiting for your agent…</span>' : "") +
      way("mcp", "Connect via MCP", "Add Erga's stateless MCP server to any agent.", "Use Erga's MCP server at " + origin + "/mcp to read and edit " + origin + addr) +
      way("token", "Connect via token", "Give your agent a temporary edit token for Erga's API.", "Use Erga's API to work on " + origin + addr + ".\\nHeader: Authorization: Bearer <a new token> (valid 12 hours)", '<label>Expires <select name="hours"><option value="12">12 hours</option></select></label>') +
      "</div></div></dialog>";
    return applyCommon(host, "connect-dialog", o);
  }

  function pagesTree(opts) {
    var o = opts || {};
    var entries = Array.isArray(o.entries) ? o.entries : [];
    var rows = entries.map(function (e) {
      var kind = e.kind || "page";
      var depth = e.depth || 0;
      var icon = kind === "folder" ? (e.expanded ? DATA.icons.folderOpen : DATA.icons.folder) : kind === "file" ? DATA.icons.file : DATA.icons.page;
      var twist = kind === "folder" ? '<span class="et-twist">' + DATA.icons.chevron + "</span>" : '<span class="et-twist none"></span>';
      return (
        '<div class="et-row ' + esc(kind) + '"' +
        (depth ? ' style="--depth:' + depth + '"' : "") +
        (e.current ? ' aria-current="page"' : "") +
        (kind === "folder" ? ' aria-expanded="' + (e.expanded ? "true" : "false") + '"' : "") + ">" +
        twist + '<span class="et-icon">' + icon + '</span><span class="et-name">' + esc(e.name || "") + "</span></div>"
      );
    }).join("");
    var foot = o.footer
      ? '<div class="et-foot"><button type="button" class="et-add">' + DATA.icons.newPage + 'New page</button><button type="button" class="et-add">' + DATA.icons.newFolder + "New folder</button></div>"
      : "";
    var html = '<div class="et"><div class="et-rows">' + rows + "</div>" + foot + "</div>";
    return applyCommon(elFromHtml(html), "pages-tree", o);
  }

  global.ErgaUI = {
    hash: DATA.hash,
    icons: DATA.icons,
    mountStyles: mountStyles,
    viewport: viewport,
    breadcrumbs: breadcrumbs,
    quickBar: quickBar,
    accountMenu: accountMenu,
    agentPane: agentPane,
    styleBar: styleBar,
    connectDialog: connectDialog,
    pagesTree: pagesTree,
  };
})(typeof window !== "undefined" ? window : globalThis);
`;
  return { code, hash };
}

/** Builds `.build/demo-ui/erga-ui.js` (+ fonts/) and optionally copies them to `outDir`. */
export function buildDemoUi(opts: { outDir?: string; root?: string } = {}): { hash: string; bytes: number; outFiles: string[] } {
  const root = opts.root ?? ROOT;
  const { code, hash } = generateDemoUiScript(root);
  const targets = [join(root, ".build", "demo-ui")];
  if (opts.outDir) targets.push(resolve(opts.outDir));

  const outFiles: string[] = [];
  for (const dir of targets) {
    mkdirSync(join(dir, "fonts"), { recursive: true });
    const jsPath = join(dir, "erga-ui.js");
    writeFileSync(jsPath, code, "utf8");
    outFiles.push(jsPath);
    for (const f of FONT_FILES) {
      const dst = join(dir, "fonts", f);
      copyFileSync(join(root, "client", "fonts", f), dst);
      outFiles.push(dst);
    }
  }
  return { hash, bytes: Buffer.byteLength(code, "utf8"), outFiles };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const outDir = outIdx >= 0 ? args[outIdx + 1] : undefined;
  if (outIdx >= 0 && !outDir) {
    console.error("Usage: bun run build:demo-ui [--out <plan-dir>]");
    process.exit(2);
  }
  const res = buildDemoUi({ outDir });
  const kb = (res.bytes / 1024).toFixed(1);
  console.log(`built erga-ui.js (${kb} KB, hash ${res.hash}) -> .build/demo-ui/${outDir ? ` and ${resolve(outDir)}` : ""}`);
}
