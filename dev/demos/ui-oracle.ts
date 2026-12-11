// Layer 6 live UI fidelity oracle for verified architecture demos:
//
// Compares shared Erga chrome rendered inside a demo page (breadcrumbs, quick-bar,
// agent-pane, style-bar, account-menu, connect-dialog, pages-tree) against Erga's
// REAL unmodified stylesheets and markup (`dev/demos/ui-ref.ts`) rendered in the same
// Chromium browser at the exact matching container width and color scheme.
//
// Three checks:
//   6a. Kit freshness & planned-UI policy (data-erga-ui-hash, data-planned-ui)
//   6b. Live geometry, DOM structure, font & computed-style parity (<= 0.75 px)
//   6c. Same-browser element-cropped pixel diff (<= 0.5% mismatch, tol 4)
//
// Demos that render no shared Erga chrome skip L6 cleanly with 0 issues.

import { resolve } from "node:path";
import type { Browser, ElementHandle, Page } from "playwright-core";
import type { DemoStatus, VerificationIssue } from "./demo-spec.ts";
import { computeUiSourceHash } from "./build-demo-ui.ts";
import { decodePng, diffRgba } from "./png-diff.ts";
import { buildLiveReferenceDoc, startUiRefServer, type ComponentKind, type DemoScanComponent, type RefServer } from "./ui-ref.ts";

export { startUiRefServer, type RefServer };

const ROOT = resolve(import.meta.dir, "../..");
export const GEOM_TOL_PX = 0.75;
export const PIXEL_DIFF_LIMIT = 0.005;
export const CHANNEL_TOL = 4;

export interface RefGeometry {
  readonly width: number;
  readonly height: number;
  readonly alignItems: string;
  readonly svgRelY: number | null;
  readonly svgWidth: number | null;
  readonly avatarWidth: number | null;
  readonly avatarHeight: number | null;
}

/** Pure L6 Check 6a: checks kit hash freshness and `data-planned-ui` policy by demo status. */
export function evaluateKitAndPlanned(
  hashes: readonly string[],
  components: readonly DemoScanComponent[],
  opts: { viewName: string; status: DemoStatus; expectedHash: string }
): { issues: VerificationIssue[]; activeComps: DemoScanComponent[]; plannedUi: string[]; checks: number } {
  const issues: VerificationIssue[] = [];
  const plannedUi: string[] = [];
  const activeComps: DemoScanComponent[] = [];
  let checks = 0;

  for (const h of hashes) {
    checks++;
    if (h != opts.expectedHash) {
      issues.push({
        layer: "L6",
        code: "UI_KIT_STALE",
        where: opts.viewName,
        message: `erga-ui.js hash "${h}" does not match current Erga UI source hash "${opts.expectedHash}" (re-run: bun run build:demo-ui --out <dir>)`,
      });
    }
  }

  for (const comp of components) {
    if (comp.planned) {
      plannedUi.push(`${comp.kind}:${comp.planned}`);
      if (opts.status == "verified") {
        issues.push({
          layer: "L6",
          code: "PLANNED_UI_IN_VERIFIED",
          where: `${opts.viewName}:${comp.kind}`,
          message: `status is "verified" so data-planned-ui="${comp.planned}" is forbidden`,
        });
      }
      continue;
    }
    activeComps.push(comp);
  }

  return { issues, activeComps, plannedUi: [...new Set(plannedUi)], checks };
}

/** Pure L6 structural, font, and geometry parity checks comparing one demo component against live Erga. */
export function evaluateComponentParity(comp: DemoScanComponent, refGeom: RefGeometry | null, where: string): VerificationIssue[] {
  const issues: VerificationIssue[] = [];

  if (!comp.interFontLoaded) {
    issues.push({
      layer: "L6",
      code: "FONT_NOT_LOADED",
      where,
      message: '"Erga Inter" font is not loaded; include erga-ui.js + fonts/ and call ErgaUI.mountStyles(shadow)',
    });
  }

  if (comp.kind == "breadcrumbs") {
    const p = comp.props as {
      brandVisible: boolean;
      brandHasSpanWrapper: boolean;
      hasDeprecatedAfterSep: boolean;
      barHeight: number;
      brandSvgRelY: number | null;
      alignItems: string;
    };
    if (p.brandVisible && !p.brandHasSpanWrapper) {
      issues.push({
        layer: "L6",
        code: "UI_STRUCTURE_DRIFT",
        where,
        message:
          '.erga-brand must wrap the wordmark <svg> in an inline <span> (real Erga: <a class="erga-brand"><span>WORDMARK</span></a>) so vertical-align baseline applies',
      });
    }
    if (p.hasDeprecatedAfterSep) {
      issues.push({
        layer: "L6",
        code: "UI_STRUCTURE_DRIFT",
        where,
        message: 'breadcrumb uses deprecated ::after "›" separator instead of real <span class="erga-sep">›</span>',
      });
    }
    if (refGeom) {
      if (Math.abs(p.barHeight - refGeom.height) > GEOM_TOL_PX) {
        issues.push({
          layer: "L6",
          code: "UI_GEOMETRY_DRIFT",
          where,
          message: `breadcrumb bar height is ${p.barHeight.toFixed(2)}px, real Erga is ${refGeom.height.toFixed(2)}px`,
        });
      }
      if (p.brandSvgRelY != null && refGeom.svgRelY != null) {
        const dy = p.brandSvgRelY - refGeom.svgRelY;
        if (Math.abs(dy) > GEOM_TOL_PX) {
          issues.push({
            layer: "L6",
            code: "UI_GEOMETRY_DRIFT",
            where,
            message: `Erga wordmark vertical offset is ${p.brandSvgRelY.toFixed(2)}px vs real Erga ${refGeom.svgRelY.toFixed(2)}px (delta ${dy >= 0 ? "+" : ""}${dy.toFixed(2)}px)`,
          });
        }
      }
      if (p.alignItems != refGeom.alignItems) {
        issues.push({
          layer: "L6",
          code: "UI_STYLE_DRIFT",
          where,
          message: `breadcrumb align-items is "${p.alignItems}", real Erga is "${refGeom.alignItems}"`,
        });
      }
    }
  } else if (comp.kind == "quick-bar") {
    const p = comp.props as { barHeight: number; avatarWidth: number | null; avatarHeight: number | null };
    if (refGeom) {
      if (Math.abs(p.barHeight - refGeom.height) > GEOM_TOL_PX) {
        issues.push({
          layer: "L6",
          code: "UI_GEOMETRY_DRIFT",
          where,
          message: `quick-bar height is ${p.barHeight.toFixed(2)}px, real Erga is ${refGeom.height.toFixed(2)}px`,
        });
      }
      if (p.avatarWidth != null && refGeom.avatarWidth != null) {
        if (
          Math.abs(p.avatarWidth - refGeom.avatarWidth) > GEOM_TOL_PX ||
          Math.abs((p.avatarHeight ?? 0) - (refGeom.avatarHeight ?? 0)) > GEOM_TOL_PX
        ) {
          issues.push({
            layer: "L6",
            code: "UI_GEOMETRY_DRIFT",
            where,
            message: `account avatar is ${p.avatarWidth.toFixed(1)}x${(p.avatarHeight ?? 0).toFixed(1)}px, real Erga is ${refGeom.avatarWidth.toFixed(1)}x${(refGeom.avatarHeight ?? 0).toFixed(1)}px`,
          });
        }
      }
    }
  } else if (comp.kind == "agent-pane") {
    const p = comp.props as {
      hasStopButton: boolean;
      open: boolean;
      glassWidth: number;
      glassHeight: number;
      fabSvgWidth: number | null;
      voiceWidth: number | null;
      voiceHeight: number | null;
    };
    if (p.hasStopButton) {
      issues.push({
        layer: "L6",
        code: "UI_STRUCTURE_DRIFT",
        where,
        message: "agent-pane renders deprecated .agent-send.stop button (removed in live Erga; use Disconnect in agent picker)",
      });
    }
    if (p.open && p.voiceWidth != null && p.voiceHeight != null) {
      if (Math.abs(p.voiceWidth - 34) > GEOM_TOL_PX || Math.abs(p.voiceHeight - 38) > GEOM_TOL_PX) {
        issues.push({
          layer: "L6",
          code: "UI_GEOMETRY_DRIFT",
          where,
          message: `.agent-voice is ${p.voiceWidth.toFixed(1)}x${p.voiceHeight.toFixed(1)}px, expected 34x38px`,
        });
      }
    }
    if (!p.open && refGeom) {
      if (Math.abs(p.glassWidth - refGeom.width) > GEOM_TOL_PX || Math.abs(p.glassHeight - refGeom.height) > GEOM_TOL_PX) {
        issues.push({
          layer: "L6",
          code: "UI_GEOMETRY_DRIFT",
          where,
          message: `collapsed agent FAB is ${p.glassWidth.toFixed(1)}x${p.glassHeight.toFixed(1)}px, real Erga is ${refGeom.width.toFixed(1)}x${refGeom.height.toFixed(1)}px`,
        });
      }
      if (p.fabSvgWidth != null && refGeom.svgWidth != null && Math.abs(p.fabSvgWidth - refGeom.svgWidth) > GEOM_TOL_PX) {
        issues.push({
          layer: "L6",
          code: "UI_GEOMETRY_DRIFT",
          where,
          message: `agent FAB mark is ${p.fabSvgWidth.toFixed(1)}px wide, real Erga is ${refGeom.svgWidth.toFixed(1)}px`,
        });
      }
    }
  } else if (comp.kind == "style-bar") {
    const p = comp.props as {
      controlCount: number;
      hasTypeButton: boolean;
      hasCommentButton: boolean;
      barWidth: number;
      barHeight: number;
    };
    if (!p.hasTypeButton || !p.hasCommentButton || p.controlCount < 7) {
      issues.push({
        layer: "L6",
        code: "UI_STRUCTURE_DRIFT",
        where,
        message: `style-bar has ${p.controlCount} controls (type=${p.hasTypeButton}, comment=${p.hasCommentButton}); live Erga has 7 controls including T ▾ and Comment`,
      });
    }
    if (refGeom && (Math.abs(p.barWidth - refGeom.width) > 2 || Math.abs(p.barHeight - refGeom.height) > GEOM_TOL_PX)) {
      issues.push({
        layer: "L6",
        code: "UI_GEOMETRY_DRIFT",
        where,
        message: `style-bar is ${p.barWidth.toFixed(1)}x${p.barHeight.toFixed(1)}px, real Erga is ${refGeom.width.toFixed(1)}x${refGeom.height.toFixed(1)}px`,
      });
    }
  } else if (comp.kind == "connect-dialog") {
    const p = comp.props as { wayCount: number; title: string };
    if (p.wayCount != 3 || p.title != "Connect an agent") {
      issues.push({
        layer: "L6",
        code: "UI_STRUCTURE_DRIFT",
        where,
        message: `connect-dialog has ${p.wayCount} ways and title "${p.title}", expected 3 ways and "Connect an agent"`,
      });
    }
  } else if (comp.kind == "account-menu") {
    const p = comp.props as { avatarWidth: number | null; avatarHeight: number | null };
    if (p.avatarWidth != null && (Math.abs(p.avatarWidth - 30) > GEOM_TOL_PX || Math.abs((p.avatarHeight ?? 0) - 30) > GEOM_TOL_PX)) {
      issues.push({
        layer: "L6",
        code: "UI_GEOMETRY_DRIFT",
        where,
        message: `.erga-account-btn is ${p.avatarWidth.toFixed(1)}x${(p.avatarHeight ?? 0).toFixed(1)}px, expected 30x30px`,
      });
    }
  }

  return issues;
}

interface DemoScanResult {
  readonly hashes: readonly string[];
  readonly components: readonly DemoScanComponent[];
}

export interface UiOracleResult {
  readonly issues: readonly VerificationIssue[];
  readonly checks: number;
  readonly plannedUi: readonly string[];
}

/** Scans `#demo` (and nested shadow roots) for ErgaUI kit tags, hashes, and legacy hand-mocked chrome. */
async function scanDemoComponents(page: Page, scheme: "light" | "dark"): Promise<DemoScanResult> {
  return page.evaluate((defaultScheme) => {
    const hashes: string[] = [];
    const foundEls: { el: HTMLElement; kind: string; tagged: boolean }[] = [];
    const seen = new Set<HTMLElement>();

    const walk = (root: Document | ShadowRoot) => {
      for (const st of root.querySelectorAll("style[data-erga-ui-hash]")) {
        const h = st.getAttribute("data-erga-ui-hash");
        if (h) hashes.push(h);
      }
      for (const el of root.querySelectorAll<HTMLElement>("[data-erga-ui]")) {
        const kind = el.getAttribute("data-erga-ui")!;
        if (!seen.has(el)) {
          seen.add(el);
          foundEls.push({ el, kind, tagged: true });
        }
      }
      const isInsideFound = (el: HTMLElement) => {
        let cur: Node | null = el;
        while (cur) {
          if (cur instanceof HTMLElement && seen.has(cur)) return true;
          cur = cur.parentNode ?? (cur instanceof ShadowRoot ? cur.host : null);
        }
        return false;
      };
      const addUntagged = (el: HTMLElement, kind: string) => {
        if (!seen.has(el) && !isInsideFound(el)) {
          seen.add(el);
          foundEls.push({ el, kind, tagged: false });
        }
      };
      for (const el of root.querySelectorAll<HTMLElement>(".erga-bar-l, .erga-crumbs, .bar-l")) {
        if (el.querySelector('.erga-brand, .wordmark, [aria-label="Erga"], .erga-crumb, .erga-here, .crumb, svg')) {
          addUntagged(el, "breadcrumbs");
        }
      }
      for (const el of root.querySelectorAll<HTMLElement>(".erga-bar-r, .erga-view-buttons, .bar-r")) {
        if (el.querySelector(".erga-view-button, .icon-btn, .me-slot, .erga-account, .quick")) {
          addUntagged(el, "quick-bar");
        }
      }
      for (const el of root.querySelectorAll<HTMLElement>(".agent")) {
        if (el.querySelector(".agent-fab, .agent-card, .agent-glass")) addUntagged(el, "agent-pane");
      }
      for (const el of root.querySelectorAll<HTMLElement>(".card.fmt, .fmt[role='toolbar']")) {
        addUntagged(el, "style-bar");
      }
      for (const anyEl of root.querySelectorAll("*")) {
        if (anyEl.shadowRoot) walk(anyEl.shadowRoot);
      }
    };

    const demoHost = document.getElementById("demo");
    if (demoHost?.shadowRoot) walk(demoHost.shadowRoot);
    else walk(document);

    const findAncestorAttr = (el: HTMLElement, attr: string): string | null => {
      let cur: Node | null = el;
      while (cur) {
        if (cur instanceof HTMLElement && cur.hasAttribute(attr)) {
          return cur.getAttribute(attr) || cur.getAttribute("data-erga-ui") || "true";
        }
        cur = cur.parentNode ?? (cur instanceof ShadowRoot ? cur.host : null);
      }
      return null;
    };

    const findViewport = (el: HTMLElement): HTMLElement | null => {
      let cur: Node | null = el;
      while (cur) {
        if (cur instanceof HTMLElement && cur.classList.contains("erga-vp")) return cur;
        cur = cur.parentNode ?? (cur instanceof ShadowRoot ? cur.host : null);
      }
      return null;
    };

    const findOpaqueBg = (start: HTMLElement | null): string => {
      let cur: Node | null = start;
      while (cur) {
        if (cur instanceof HTMLElement) {
          const bg = getComputedStyle(cur).backgroundColor;
          if (bg && bg != "rgba(0, 0, 0, 0)" && bg != "transparent") return bg;
        }
        cur = cur.parentNode ?? (cur instanceof ShadowRoot ? cur.host : null);
      }
      return getComputedStyle(document.body).backgroundColor;
    };

    const interFontLoaded = document.fonts.check('500 13.5px "Erga Inter"');
    const components: DemoScanComponent[] = [];
    const handles: HTMLElement[] = [];
    (window as unknown as { __ergaUiTargets?: HTMLElement[] }).__ergaUiTargets = handles;

    for (const item of foundEls) {
      const { el, kind, tagged } = item;
      const targetEl =
        kind == "style-bar" && el.shadowRoot
          ? (el.shadowRoot.querySelector<HTMLElement>("#fmt") ?? el)
          : kind == "connect-dialog" && el.shadowRoot
            ? (el.shadowRoot.querySelector<HTMLElement>("dialog") ?? el)
            : el;

      const cs = getComputedStyle(targetEl);
      const r = targetEl.getBoundingClientRect();
      if (cs.display == "none" || r.width < 1 || r.height < 1) continue;

      const vp = findViewport(el);
      const containerEl = vp ?? (el.offsetParent instanceof HTMLElement && el.offsetParent != document.body ? el.offsetParent : null);
      const vpRect = containerEl?.getBoundingClientRect();
      const containerWidth = vpRect && vpRect.width > 0 ? vpRect.width : window.innerWidth;
      const containerHeight = vpRect && vpRect.height > 0 ? vpRect.height : window.innerHeight;
      const scale = targetEl.offsetWidth > 0 ? r.width / targetEl.offsetWidth : 1;
      const dark =
        kind == "style-bar" && el.shadowRoot
          ? Boolean(el.shadowRoot.querySelector(".c.dark"))
          : kind == "connect-dialog"
            ? el.classList.contains("dark")
            : vp
              ? vp.classList.contains("page-dark") || vp.getAttribute("data-theme") == "dark"
              : defaultScheme == "dark";
      const pageWhite = vp ? vp.classList.contains("page-white") : !dark;
      const editing = vp ? vp.classList.contains("erga-editing") && vp.classList.contains("erga-editor-ready") : false;
      const agentOpen = vp ? vp.classList.contains("agent-open") : false;
      const agentRight = vp ? vp.classList.contains("agent-right") : false;

      let props: Record<string, unknown> = {};
      if (kind == "breadcrumbs") {
        const brandEl = el.querySelector<HTMLElement>(".erga-brand, .nav-brand, .brand");
        const svgEl =
          brandEl?.querySelector<SVGElement>("svg") ?? el.querySelector<SVGElement>('svg.wordmark, svg[aria-label="Erga"], a > svg');
        const svgRect = svgEl?.getBoundingClientRect();
        const brandVisible = Boolean(svgRect && svgRect.width > 0 && svgRect.height > 0);
        const brandHasSpanWrapper = Boolean(
          brandEl && svgEl && svgEl.parentElement?.tagName == "SPAN" && svgEl.parentElement.parentElement == brandEl
        );
        const crumbs = [...el.querySelectorAll<HTMLElement>("a.erga-crumb, a.nav-back, a.crumb")]
          .filter((a) => getComputedStyle(a).display != "none")
          .map((a) => (a.textContent ?? "").trim());
        const hereEl = [...el.querySelectorAll<HTMLElement>(".erga-here, .nav-title")].find(
          (n) => !n.hidden && getComputedStyle(n).display != "none"
        );
        const title = hereEl ? (hereEl.textContent ?? "").trim() : null;
        const firstCrumbOrHere = [...el.querySelectorAll<HTMLElement>("a.erga-crumb, .erga-here, .nav-title")].find(
          (n) => !n.hidden && getComputedStyle(n).display != "none"
        );
        const afterContent = firstCrumbOrHere ? getComputedStyle(firstCrumbOrHere, "::after").content : "none";
        const brandAfter = brandEl ? getComputedStyle(brandEl, "::after").content : "none";
        const hasDeprecatedAfterSep =
          (afterContent && afterContent != "none" && afterContent.includes("›")) ||
          (brandAfter && brandAfter != "none" && brandAfter.includes("›"));

        props = {
          crumbs,
          title,
          tree: Boolean(el.querySelector(".erga-tree-btn, .nav-caret")),
          treeOpen: hereEl?.getAttribute("aria-expanded") == "true",
          tight: el.classList.contains("tight"),
          editor: el.classList.contains("chrome-nav"),
          brandVisible,
          brandHasSpanWrapper,
          hasDeprecatedAfterSep,
          barHeight: r.height / scale,
          alignItems: cs.alignItems,
          lineHeight: parseFloat(cs.lineHeight) || 0,
          brandSvgRelY: brandVisible && svgRect ? (svgRect.top - r.top) / scale : null,
          brandSvgWidth: brandVisible && svgRect ? svgRect.width / scale : null,
          brandSvgHeight: brandVisible && svgRect ? svgRect.height / scale : null,
          fontFamily: cs.fontFamily,
        };
      } else if (kind == "quick-bar") {
        const actions: string[] = [];
        for (const b of el.querySelectorAll<HTMLElement>(".erga-view-button, .icon-btn")) {
          const br = b.getBoundingClientRect();
          if (getComputedStyle(b).display == "none" || br.width < 1) continue;
          if (b.classList.contains("erga-full-button") || b.id == "btn-full") actions.push("full");
          else if (b.classList.contains("erga-edit-button") || b.id == "btn-edit") actions.push("edit");
          else if (b.classList.contains("erga-agent-share") || b.id == "btn-agent-share") actions.push("agentShare");
          else if (b.classList.contains("erga-documents-button") || b.id == "btn-documents") actions.push("docs");
          else if (b.classList.contains("erga-home-button")) actions.push("home");
        }
        const avBtn = [...el.querySelectorAll<HTMLElement>(".erga-account-btn, .avatar.me")].find((n) => {
          const nr = n.getBoundingClientRect();
          return nr.width > 0 && nr.height > 0;
        });
        const avRect = avBtn ? avBtn.getBoundingClientRect() : null;
        props = {
          actions,
          editing,
          hasEditGroup: Boolean(el.querySelector(".edit-group") && editing),
          hasAccount: Boolean(avRect && avRect.width > 0),
          accountSignedOut: Boolean(el.querySelector(".erga-account-out")),
          accountInitial: (avBtn?.textContent ?? "A").trim().slice(0, 1) || "A",
          accountColor: avBtn ? getComputedStyle(avBtn).getPropertyValue("--c").trim() || "#e5730b" : "#e5730b",
          barHeight: r.height / scale,
          avatarWidth: avRect ? avRect.width / scale : null,
          avatarHeight: avRect ? avRect.height / scale : null,
        };
      } else if (kind == "agent-pane") {
        const glass = el.querySelector<HTMLElement>(".agent-glass") ?? el;
        const gr = glass.getBoundingClientRect();
        const open = agentOpen || gr.width / scale > 100;
        const fab = el.querySelector<HTMLElement>(".agent-fab");
        const fabSvg = fab?.querySelector<SVGElement>("svg");
        const voice = el.querySelector<HTMLElement>(".agent-voice");
        const voiceRect = voice && getComputedStyle(voice).display != "none" ? voice.getBoundingClientRect() : null;
        const head = el.querySelector<HTMLElement>(".agent-head");
        const modelBtn = el.querySelector<HTMLElement>(".model-btn");
        const modelEl = el.querySelector<HTMLElement>(".agent-head .model");
        props = {
          open,
          glassWidth: gr.width / scale,
          glassHeight: gr.height / scale,
          fabSvgWidth: fabSvg ? fabSvg.getBoundingClientRect().width / scale : null,
          voiceWidth: voiceRect ? voiceRect.width / scale : null,
          voiceHeight: voiceRect ? voiceRect.height / scale : null,
          hasVoice: Boolean(voiceRect && voiceRect.width > 0),
          hasStopButton: Boolean(el.querySelector(".agent-send.stop")),
          hasPicker: Boolean(modelBtn),
          modelText: (modelBtn?.textContent ?? modelEl?.textContent ?? "").trim(),
          local: Boolean(head?.classList.contains("is-local")),
          disconnected: Boolean(head?.classList.contains("is-disconnected") || fab?.classList.contains("disconnected")),
          busy: Boolean(fab?.classList.contains("busy")),
        };
      } else if (kind == "style-bar") {
        const sr = el.shadowRoot;
        const pane = (sr ?? el).querySelector<HTMLElement>("#style, .pane");
        const btns = pane ? [...pane.querySelectorAll<HTMLElement>("button")].filter((b) => getComputedStyle(b).display != "none") : [];
        const activeStyles = btns.filter((b) => b.getAttribute("aria-pressed") == "true" && b.dataset.style).map((b) => b.dataset.style!);
        props = {
          controlCount: btns.length,
          hasTypeButton: Boolean((sr ?? el).querySelector("button.type")),
          hasCommentButton: Boolean((sr ?? el).querySelector('[data-act="comment"]')),
          blockLabel: ((sr ?? el).querySelector("#type-sign")?.textContent ?? "T").trim(),
          activeStyles,
          barWidth: r.width / scale,
          barHeight: r.height / scale,
        };
      } else if (kind == "connect-dialog") {
        const sr = el.shadowRoot;
        props = {
          wayCount: (sr ?? el).querySelectorAll(".way").length,
          title: ((sr ?? el).querySelector("h2")?.textContent ?? "").trim(),
        };
      } else if (kind == "account-menu") {
        const avRect = el.querySelector<HTMLElement>(".erga-account-btn")?.getBoundingClientRect();
        props = {
          avatarWidth: avRect ? avRect.width / scale : null,
          avatarHeight: avRect ? avRect.height / scale : null,
        };
      }

      const shotTarget =
        kind == "agent-pane"
          ? ((props.open ? el.querySelector<HTMLElement>(".agent-head") : el.querySelector<HTMLElement>(".agent-glass")) ?? targetEl)
          : targetEl;

      const idx = handles.length;
      handles.push(shotTarget);

      components.push({
        idx,
        kind: kind as ComponentKind,
        tagged,
        inline: el.getAttribute("data-erga-inline") == "true",
        planned: findAncestorAttr(el, "data-planned-ui"),
        containerWidth,
        containerHeight,
        containerBg: findOpaqueBg(vp ?? el.parentElement),
        containerBand: vp ? getComputedStyle(vp).getPropertyValue("--band").trim() : "",
        dark,
        pageWhite,
        editing,
        agentOpen,
        agentRight,
        scale,
        rect: { x: r.left, y: r.top, width: r.width, height: r.height },
        interFontLoaded,
        props,
      });
    }

    return { hashes: [...new Set(hashes)], components };
  }, scheme);
}

/** Captures an isolated PNG screenshot of a demo component, temporarily hiding sibling content inside `.erga-vp`. */
async function screenshotDemoTarget(page: Page, idx: number): Promise<Buffer | null> {
  const handle = (await page.evaluateHandle((i) => {
    const arr = (window as unknown as { __ergaUiTargets?: HTMLElement[] }).__ergaUiTargets;
    return arr?.[i] ?? null;
  }, idx)) as ElementHandle<HTMLElement | null>;

  const el = handle.asElement();
  if (!el) return null;

  const hiddenSiblings = await page.evaluate((i) => {
    const target = (window as unknown as { __ergaUiTargets?: HTMLElement[] }).__ergaUiTargets?.[i];
    if (!target) return 0;
    const chain = new Set<Node>();
    let cur: Node | null = target;
    let vp: HTMLElement | null = null;
    while (cur) {
      chain.add(cur);
      if (cur instanceof HTMLElement && cur.classList.contains("erga-vp")) {
        vp = cur;
        break;
      }
      cur = cur.parentNode ?? (cur instanceof ShadowRoot ? cur.host : null);
    }
    if (!vp) return 0;
    const saved: { el: HTMLElement; prev: string; prio: string }[] = [];
    for (const child of [...vp.children] as HTMLElement[]) {
      if (chain.has(child)) continue;
      saved.push({
        el: child,
        prev: child.style.getPropertyValue("opacity"),
        prio: child.style.getPropertyPriority("opacity"),
      });
      child.style.setProperty("opacity", "0", "important");
    }
    (window as unknown as { __ergaSavedVis?: { el: HTMLElement; prev: string; prio: string }[] }).__ergaSavedVis = saved;
    return saved.length;
  }, idx);

  try {
    return await el.screenshot({ animations: "disabled" });
  } catch {
    return null;
  } finally {
    if (hiddenSiblings) {
      await page.evaluate(() => {
        const saved = (window as unknown as { __ergaSavedVis?: { el: HTMLElement; prev: string; prio: string }[] }).__ergaSavedVis ?? [];
        for (const s of saved) {
          if (s.prev) s.el.style.setProperty("opacity", s.prev, s.prio);
          else s.el.style.removeProperty("opacity");
        }
      });
    }
    await handle.dispose();
  }
}

/** Runs Layer 6 UI fidelity verification for a single rendered viewport of a demo page. */
export async function auditDemoUiFidelity(
  page: Page,
  browser: Browser,
  opts: { viewName: string; scheme: "light" | "dark"; status: DemoStatus; refServer: RefServer }
): Promise<UiOracleResult> {
  await page.evaluate(() => document.fonts.ready);
  const scan = await scanDemoComponents(page, opts.scheme);

  // Clean skip: demos that show no Erga UI chrome and no kit styles incur zero L6 failures.
  if (scan.hashes.length == 0 && scan.components.length == 0) {
    return { issues: [], checks: 0, plannedUi: [] };
  }

  // Check 6a: kit freshness & planned-UI policy
  const gate = evaluateKitAndPlanned(scan.hashes, scan.components, {
    viewName: opts.viewName,
    status: opts.status,
    expectedHash: computeUiSourceHash(ROOT),
  });
  const issues: VerificationIssue[] = [...gate.issues];
  const plannedUi = gate.plannedUi;
  let checks = gate.checks;
  const activeComps = gate.activeComps;

  if (activeComps.length == 0) {
    return { issues, checks, plannedUi };
  }

  const refCtx = await browser.newContext({
    viewport: { width: 1058, height: 600 },
    colorScheme: opts.scheme,
    reducedMotion: "reduce",
  });
  const refPage = await refCtx.newPage();

  try {
    for (const comp of activeComps) {
      const where = `${opts.viewName}:${comp.kind}#${comp.idx}`;
      checks++;

      const needsRef = comp.kind == "breadcrumbs" || comp.kind == "quick-bar" || comp.kind == "agent-pane" || comp.kind == "style-bar";
      if (!needsRef) {
        issues.push(...evaluateComponentParity(comp, null, where));
        continue;
      }

      // Check 6b: live unmodified Erga reference page geometry & computed style comparison
      const refW = Math.max(320, Math.min(1440, Math.round(comp.containerWidth)));
      const refH = Math.max(480, Math.round(comp.containerHeight));
      await refPage.setViewportSize({ width: refW, height: refH });
      await refPage.emulateMedia({ colorScheme: comp.dark ? "dark" : "light", reducedMotion: "reduce" });

      const refDoc = buildLiveReferenceDoc(comp, opts.refServer.port);
      await refPage.setContent(refDoc.html, { waitUntil: "load" });
      await refPage.evaluate(() => document.fonts.ready);

      const refGeom = await refPage.evaluate(
        ({ sel, hostSel }) => {
          const root = hostSel ? document.querySelector(hostSel)?.shadowRoot : document;
          const el = root?.querySelector<HTMLElement>(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          const svg = el.querySelector<SVGElement>("a.erga-brand svg, .agent-fab svg");
          const svgR = svg?.getBoundingClientRect();
          const av = [...el.querySelectorAll<HTMLElement>(".erga-account-btn, .avatar.me")].find((n) => {
            const nr = n.getBoundingClientRect();
            return nr.width > 0 && nr.height > 0;
          });
          const avR = av ? av.getBoundingClientRect() : null;
          return {
            width: r.width,
            height: r.height,
            alignItems: cs.alignItems,
            svgRelY: svgR && svgR.width > 0 ? svgR.top - r.top : null,
            svgWidth: svgR && svgR.width > 0 ? svgR.width : null,
            avatarWidth: avR ? avR.width : null,
            avatarHeight: avR ? avR.height : null,
          };
        },
        { sel: refDoc.targetSel, hostSel: refDoc.inShadowHost ?? null }
      );

      issues.push(...evaluateComponentParity(comp, refGeom, where));
      if (!refGeom) continue;

      // Check 6c: Same-browser element-cropped pixel diff for 1x unscaled components
      const canPixelDiff =
        Math.abs(comp.scale - 1) < 0.02 &&
        comp.rect.width >= 16 &&
        comp.rect.height >= 16 &&
        comp.rect.x >= 0 &&
        comp.rect.y >= 0 &&
        (comp.kind == "breadcrumbs" ||
          comp.kind == "quick-bar" ||
          comp.kind == "style-bar" ||
          (comp.kind == "agent-pane" && !(comp.props as { open: boolean }).open));

      if (canPixelDiff) {
        const demoPngBuf = await screenshotDemoTarget(page, comp.idx);
        const refElHandle = await refPage.evaluateHandle(
          ({ sel, hostSel }) => {
            const root = hostSel ? document.querySelector(hostSel)?.shadowRoot : document;
            return root?.querySelector<HTMLElement>(sel) ?? null;
          },
          { sel: refDoc.targetSel, hostSel: refDoc.inShadowHost ?? null }
        );
        const refEl = refElHandle.asElement();
        const refPngBuf = refEl ? await refEl.screenshot({ animations: "disabled" }).catch(() => null) : null;
        await refElHandle.dispose();

        if (demoPngBuf && refPngBuf) {
          const diff = diffRgba(decodePng(demoPngBuf), decodePng(refPngBuf), { channelTolerance: CHANNEL_TOL });
          if (diff.sizeMismatch) {
            issues.push({
              layer: "L6",
              code: "UI_PIXEL_DRIFT",
              where,
              message: `rendered box size differs from real Erga by (${diff.sizeDelta.dw >= 0 ? "+" : ""}${diff.sizeDelta.dw}px, ${diff.sizeDelta.dh >= 0 ? "+" : ""}${diff.sizeDelta.dh}px)`,
            });
          } else if (diff.mismatchRatio > PIXEL_DIFF_LIMIT) {
            issues.push({
              layer: "L6",
              code: "UI_PIXEL_DRIFT",
              where,
              message: `element screenshot differs from live Erga by ${(diff.mismatchRatio * 100).toFixed(2)}% (${diff.mismatchPixels}/${diff.totalPixels} px, limit ${(PIXEL_DIFF_LIMIT * 100).toFixed(1)}%)`,
            });
          }
        }
      }
    }
  } finally {
    await refCtx.close();
  }

  return { issues, checks, plannedUi: [...new Set(plannedUi)] };
}
