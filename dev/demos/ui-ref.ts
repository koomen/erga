// Live unmodified Erga HTML/CSS reference renderer for Layer 6 UI fidelity checks.
// Serves Erga's real Inter woff2 fonts locally and builds canonical HTML using Erga's
// raw unmodified stylesheets so `dev/demos/ui-oracle.ts` compares demos directly against live Erga.

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { extractComponentStyles, extractErgaIcons } from "./build-demo-ui.ts";

const ROOT = resolve(import.meta.dir, "../..");

export type ComponentKind = "breadcrumbs" | "quick-bar" | "agent-pane" | "style-bar" | "account-menu" | "connect-dialog" | "pages-tree";

export interface MeasuredRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DemoScanComponent {
  readonly idx: number;
  readonly kind: ComponentKind;
  readonly tagged: boolean;
  readonly inline: boolean;
  readonly planned: string | null;
  readonly containerWidth: number;
  readonly containerHeight: number;
  readonly containerBg: string;
  readonly containerBand: string;
  readonly dark: boolean;
  readonly pageWhite: boolean;
  readonly editing: boolean;
  readonly agentOpen: boolean;
  readonly agentRight: boolean;
  readonly scale: number;
  readonly rect: MeasuredRect;
  readonly interFontLoaded: boolean;
  readonly props: Record<string, unknown>;
}

export interface RefServer {
  readonly port: number;
  stop(): void;
}

/** Lightweight local HTTP server serving Erga's real Inter woff2 fonts for the reference page. */
export function startUiRefServer(root = ROOT): RefServer {
  const fontNormal = readFileSync(join(root, "client/fonts/inter-latin-normal.woff2"));
  const fontItalic = readFileSync(join(root, "client/fonts/inter-latin-italic.woff2"));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname;
      const headers = { "Content-Type": "font/woff2", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" };
      if (p == "/fonts/inter-latin-normal.woff2") return new Response(fontNormal, { headers });
      if (p == "/fonts/inter-latin-italic.woff2") return new Response(fontItalic, { headers });
      return new Response("Not found", { status: 404 });
    },
  });
  return { port: server.port!, stop: () => server.stop(true) };
}

let cachedRawAssets: {
  chromeCss: string;
  styleBarCss: string;
  connectDialogCss: string;
  icons: Record<string, string>;
} | null = null;

function loadRawErgaAssets() {
  if (cachedRawAssets) return cachedRawAssets;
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
  const chromeCss = sheetPaths.map((p) => readFileSync(join(ROOT, p), "utf8")).join("\n\n");
  const { styleBarCss, connectDialogCss } = extractComponentStyles(ROOT);
  const icons = extractErgaIcons(ROOT);
  cachedRawAssets = { chromeCss, styleBarCss, connectDialogCss, icons };
  return cachedRawAssets;
}

function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fontFaceCss(port: number): string {
  const range =
    "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD";
  return `@font-face{font-family:"Erga Inter";font-style:normal;font-weight:400 700;font-display:block;src:url("http://127.0.0.1:${port}/fonts/inter-latin-normal.woff2") format("woff2");unicode-range:${range};}
@font-face{font-family:"Erga Inter";font-style:italic;font-weight:400 700;font-display:block;src:url("http://127.0.0.1:${port}/fonts/inter-latin-italic.woff2") format("woff2");unicode-range:${range};}`;
}

/** Builds a real unmodified Erga HTML reference document matching the demo component's props. */
export function buildLiveReferenceDoc(comp: DemoScanComponent, port: number): { html: string; targetSel: string; inShadowHost?: string } {
  const { chromeCss, styleBarCss, connectDialogCss, icons } = loadRawErgaAssets();
  const fonts = fontFaceCss(port);
  const htmlCls = [comp.dark ? "page-dark" : "page-light", !comp.dark && comp.pageWhite ? "page-white" : "", "erga-can-full"]
    .filter(Boolean)
    .join(" ");
  const bodyCls = [
    "no-motion",
    comp.editing ? "erga-editing erga-editor-ready" : "",
    comp.agentOpen ? "agent-open" : "",
    comp.agentRight ? "agent-right" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const bandCss = comp.containerBand ? `--band: ${comp.containerBand};` : "";
  const bgCss = comp.containerBg && comp.containerBg != "rgba(0, 0, 0, 0)" ? comp.containerBg : "var(--band, var(--bg))";
  const inlineOverride = comp.inline
    ? ".erga-bar, .agent { position: relative !important; top: auto !important; left: auto !important; right: auto !important; bottom: auto !important; }"
    : "";
  const wrapPage = (body: string) =>
    `<!doctype html><html class="${htmlCls}" data-theme="${comp.dark ? "dark" : "light"}"><head><style>${fonts}\n${chromeCss}\nhtml, body { ${bandCss} background: ${bgCss}; margin: 0; padding: 0; }\n${inlineOverride}</style></head><body class="${bodyCls}">${body}</body></html>`;

  if (comp.kind == "breadcrumbs") {
    const p = comp.props as {
      crumbs: string[];
      title: string | null;
      tree: boolean;
      treeOpen: boolean;
      tight: boolean;
      editor: boolean;
    };
    const sep = '<span class="erga-sep" aria-hidden="true">›</span>';
    const steps = p.crumbs.map((label, i) => {
      const cls = `erga-crumb${p.editor && i == 0 ? " nav-back" : ""}`;
      return `${sep}<a class="${cls}" href="#"${p.editor && i == 0 ? ' id="nav-back"' : ""}>${p.editor && i == 0 ? `<span>${escHtml(label)}</span>` : escHtml(label)}</a>`;
    });
    if (p.title != null && p.title != "") {
      const here = p.tree
        ? `<button type="button" class="erga-here erga-tree-btn" aria-expanded="${p.treeOpen ? "true" : "false"}"><span>${escHtml(p.title)}</span>${icons.caret}</button>`
        : `<span class="erga-here" aria-current="page"><span>${escHtml(p.title)}</span></span>`;
      steps.push(`${sep}${here}`);
    }
    const edTitle = p.editor
      ? `<button type="button" class="nav-title" id="doc-title" aria-expanded="${p.treeOpen ? "true" : "false"}"${p.title ? "" : " hidden"}><span id="doc-title-text">${escHtml(p.title ?? "")}</span>${icons.navCaret}</button>`
      : "";
    const navCls = `erga-crumbs erga-bar erga-bar-l${p.editor ? " chrome chrome-nav" : ""}${p.tight ? " tight" : ""}`;
    const brandCls = `erga-brand${p.editor ? " nav-brand" : ""}`;
    const body = `<nav class="${navCls}" aria-label="Breadcrumbs"><a class="${brandCls}" href="#" draggable="false"><span>${icons.wordmark}</span></a>${steps.join("")}${edTitle}</nav>`;
    return { html: wrapPage(body), targetSel: "nav.erga-crumbs" };
  }

  if (comp.kind == "quick-bar") {
    const p = comp.props as {
      actions: string[];
      hasAccount: boolean;
      accountSignedOut: boolean;
      accountInitial: string;
      accountColor: string;
      editing: boolean;
      hasEditGroup: boolean;
    };
    const btnHtml = (name: string) => {
      if (name == "new") return `<button type="button" class="erga-view-button icon-btn erga-new-btn" id="btn-new">${icons.new}</button>`;
      if (name == "full")
        return `<button type="button" class="erga-view-button icon-btn erga-full-button" id="btn-full">${icons.full}</button>`;
      if (name == "edit")
        return `<a href="#edit" class="erga-view-button icon-btn erga-edit-button" id="btn-edit" aria-pressed="${p.editing ? "true" : "false"}">${icons.edit}</a>`;
      if (name == "agentShare")
        return `<button type="button" class="erga-view-button icon-btn erga-agent-share" id="btn-agent-share">${icons.agentShare}</button>`;
      if (name == "docs")
        return `<a href="#docs" class="erga-view-button icon-btn erga-documents-button" id="btn-documents">${icons.docs}</a>`;
      if (name == "home") return `<a href="#home" class="erga-view-button icon-btn erga-home-button">${icons.home}</a>`;
      return "";
    };
    const editGroup = p.hasEditGroup
      ? `<div class="edit-group settled" id="edit-group"><div class="edit-group-inner"><button type="button" class="icon-btn" id="btn-share">${icons.share}</button><button type="button" class="icon-btn" id="btn-settings">${icons.settings}</button></div></div>`
      : "";
    let acts = "";
    for (const a of p.actions) {
      if (a == "edit" && editGroup) acts += editGroup;
      acts += btnHtml(a);
    }
    const corner = !p.hasAccount
      ? ""
      : p.accountSignedOut
        ? `<div class="me-slot"><div class="erga-account" data-erga-account="out"><button type="button" class="erga-account-btn erga-account-out">${icons.person}</button></div></div>`
        : `<div class="me-slot"><div class="erga-account" data-erga-account="in"><button type="button" class="erga-account-btn" style="--c: ${escHtml(p.accountColor)}"><span aria-hidden="true">${escHtml(p.accountInitial)}</span></button></div></div>`;
    const editorMe =
      p.editing && p.hasAccount && !p.accountSignedOut
        ? `<div class="me-slot" id="me"><button type="button" class="avatar me" style="--c: ${escHtml(p.accountColor)}">${escHtml(p.accountInitial)}</button></div>`
        : "";
    const body = `<div class="erga-view-buttons erga-bar erga-bar-r chrome chrome-top"><div class="quick"><div class="quick-inner">${acts}</div></div>${corner}${editorMe}</div>`;
    return { html: wrapPage(body), targetSel: ".erga-view-buttons" };
  }

  if (comp.kind == "agent-pane") {
    const p = comp.props as {
      open: boolean;
      modelText: string;
      hasPicker: boolean;
      local: boolean;
      disconnected: boolean;
      busy: boolean;
      hasVoice: boolean;
    };
    const headCls = `agent-head${p.local ? " is-local" : ""}${p.disconnected ? " is-disconnected" : ""}`;
    const headBtnHtml = p.local
      ? `<span class="dot"></span><b>${escHtml(p.modelText)}</b>${p.disconnected ? " <i>(disconnected)</i>" : ""}`
      : `<b>Erga Agent</b>${p.modelText ? ` (${escHtml(p.modelText)})` : ""}`;
    const modelHtml = p.hasPicker ? `<button type="button" class="model-btn" id="agent-model-btn">${headBtnHtml}</button>` : headBtnHtml;
    const voiceHtml = p.hasVoice ? `<button type="button" id="agent-voice" class="icon-btn agent-voice">${icons.voice}</button>` : "";
    const fabCls = `agent-fab${p.busy ? " busy" : ""}${p.disconnected ? " disconnected" : ""}`;
    const body = `<aside id="agent" class="agent"><div class="agent-glass"><button type="button" class="${fabCls}" id="agent-fab">${icons.mark}</button><div class="agent-card"${p.open ? "" : " inert"}><div class="${headCls}"><span class="model">${modelHtml}</span><button type="button" class="icon-btn" id="agent-reset">${icons.reset}</button><button type="button" class="icon-btn" id="agent-close">${icons.collapse}</button></div><div class="agent-log"></div><form class="agent-compose"><div class="agent-field"><textarea rows="1" placeholder="Ask the agent…"></textarea></div>${voiceHtml}<button type="submit" class="agent-send">Send</button></form></div></div></aside>`;
    return { html: wrapPage(body), targetSel: p.open ? ".agent-head" : ".agent-glass" };
  }

  if (comp.kind == "style-bar") {
    const p = comp.props as { blockLabel: string; activeStyles: string[] };
    const active = new Set(p.activeStyles ?? []);
    const inner = `<style>${styleBarCss}\n.fmt{position:relative;left:auto;top:auto;transform:none;display:inline-block;}</style><div class="c${comp.dark ? " dark" : ""}"><div class="card fmt" id="fmt" role="toolbar"><div class="panes"><div class="pane" id="style"><button type="button" class="type" id="type" data-act="type"><span id="type-sign"><span class="t">${escHtml(p.blockLabel || "T")}</span></span>${icons.down}</button><span class="sep"></span><button type="button" data-style="strong" aria-pressed="${active.has("strong") ? "true" : "false"}"><b>B</b></button><button type="button" data-style="em" aria-pressed="${active.has("em") ? "true" : "false"}"><i>I</i></button><button type="button" data-style="code" aria-pressed="${active.has("code") ? "true" : "false"}">${icons.code}</button><span class="sep"></span><button type="button" data-act="link" aria-pressed="${active.has("link") ? "true" : "false"}">${icons.link}</button><span class="sep"></span><button type="button" data-act="clear">${icons.clear}</button><span class="sep"></span><button type="button" data-act="comment">${icons.comment}</button></div></div></div></div>`;
    return {
      html: `<!doctype html><html><head><style>${fonts}\nhtml, body { background: ${comp.containerBg || (comp.dark ? "#18181b" : "#ffffff")}; margin: 0; padding: 16px; }</style></head><body><erga-controls id="ref-host"></erga-controls><script>document.getElementById("ref-host").attachShadow({mode:"open"}).innerHTML=${JSON.stringify(inner)};</script></body></html>`,
      targetSel: "#fmt",
      inShadowHost: "#ref-host",
    };
  }

  return {
    html: `<!doctype html><html class="${htmlCls}"><head><style>${fonts}\n${chromeCss}\n${connectDialogCss}</style></head><body class="${bodyCls}"></body></html>`,
    targetSel: "body",
  };
}
