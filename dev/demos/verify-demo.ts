#!/usr/bin/env bun
// Deterministic architecture & UI fidelity demo verifier CLI (Layers 1-6):
//
//   bun run verify-demo dev/demos/chat-native-bridge.spec.ts
//   bun run verify-demo dev/demos/chat-native-bridge.spec.ts --html path/to/index.html
//   bun run verify-demo --html path/to/index.html [--status proposal|verified]
//   bun run verify-demo dev/demos/chat-native-bridge.spec.ts --no-trace --no-ui --json
//
// Runs L1 Static Grounding, L2 Executable Oracles (gate(), contracts/bridge/protocol.ts, *Step()),
// L3 Lifecycle Typestate across all toggle combos, L4 Real Execution Traces,
// L5 Playwright DOM/Scrubber verification at desktop (1058px) and phone (390px)
// in light & dark mode, and L6 Live Erga UI Fidelity checks against Erga's real
// unmodified stylesheets and markup.

import { existsSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { encodeLedger, type DemoSpec, type DemoStatus, type VerificationIssue, type VerificationLedger } from "./demo-spec.ts";
import { auditDemoUiFidelity, startUiRefServer } from "./ui-oracle.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".json": "application/json",
};

export interface DomAuditOptions {
  readonly status?: DemoStatus;
  readonly checkUi?: boolean;
  readonly views?: readonly { name: string; width: number; height: number; scheme: "light" | "dark" }[];
  readonly browser?: Browser;
}

export interface DomAuditResult {
  readonly issues: readonly VerificationIssue[];
  readonly measuredDurs: Record<string, Record<string, number>>;
  readonly uiChecks: number;
  readonly plannedUi: readonly string[];
}

const DEFAULT_VIEWS: readonly { name: string; width: number; height: number; scheme: "light" | "dark" }[] = [
  { name: "desktop-light", width: 1058, height: 920, scheme: "light" },
  { name: "desktop-dark", width: 1058, height: 920, scheme: "dark" },
  { name: "phone-light", width: 390, height: 844, scheme: "light" },
  { name: "phone-dark", width: 390, height: 844, scheme: "dark" },
];

/** Layers 5 + 6: verifies rendered HTML, shadow DOM layout, and live Erga UI fidelity in headless Chromium. */
export async function verifyDemoDom(htmlPath: string, opts: DomAuditOptions = {}): Promise<DomAuditResult> {
  const abs = resolve(htmlPath);
  const rootDir = dirname(abs);
  const fileName = abs.slice(rootDir.length + 1);
  const status: DemoStatus = opts.status ?? "proposal";
  const checkUi = opts.checkUi ?? true;
  const views = opts.views ?? DEFAULT_VIEWS;

  const issues: VerificationIssue[] = [];
  const measuredDurs: Record<string, Record<string, number>> = {};
  const plannedUi = new Set<string>();
  let uiChecks = 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      const pathname = decodeURIComponent(u.pathname);
      let p = join(rootDir, pathname);
      if (existsSync(join(p, "index.html"))) p = join(p, "index.html");
      if (!existsSync(p) && pathname.startsWith("/erga/")) {
        const shared = join(REPO_ROOT, "templates/shared", pathname.slice("/erga/".length));
        if (existsSync(shared)) p = shared;
      }
      if (!existsSync(p)) return new Response("Not found", { status: 404 });
      return new Response(Bun.file(p), { headers: { "Content-Type": MIME[extname(p)] || "application/octet-stream" } });
    },
  });

  const refServer = checkUi ? startUiRefServer() : null;
  const browser = opts.browser ?? (await chromium.launch());
  const ownBrowser = !opts.browser;
  try {
    const url = `http://127.0.0.1:${server.port}/${fileName}`;

    for (const v of views) {
      const ctx = await browser.newContext({
        viewport: { width: v.width, height: v.height },
        colorScheme: v.scheme,
        reducedMotion: "reduce",
      });
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      page.on("console", (m) => {
        if (m.type() == "error") errors.push(`console.error: ${m.text()}`);
      });

      await page.goto(url, { waitUntil: "domcontentloaded" });
      await page
        .waitForFunction(
          () => {
            const d = document.getElementById("demo");
            const sr = d?.shadowRoot;
            return Boolean(
              sr &&
                (sr.querySelector(".node, .erga-vp, [data-erga-ui], .erga-bar, .erga-bar-l, .erga-bar-r, .agent") || sr.children.length > 0)
            );
          },
          null,
          { timeout: 6000 }
        )
        .catch(() => {
          issues.push({
            layer: "L5",
            code: "DEMO_NOT_MOUNTED",
            where: v.name,
            message: errors.length ? errors.join("; ") : "#demo did not mount inside shadowRoot within 6 s",
          });
        });

      // Layer 6 runs before L5 clicks toggle buttons so it audits the clean initial rendered state.
      if (checkUi && refServer) {
        const ui = await auditDemoUiFidelity(page, browser, {
          viewName: v.name,
          scheme: v.scheme,
          status,
          refServer,
        });
        uiChecks += ui.checks;
        for (const p of ui.plannedUi) plannedUi.add(p);
        issues.push(...ui.issues);
      }

      const res = await page.evaluate(() => {
        const host = document.getElementById("demo");
        const sr = host?.shadowRoot;
        if (!sr) return { missingRoot: true, overlaps: [], clipped: [], badSpots: [], durs: null };

        const cards = [...sr.querySelectorAll(".node")] as HTMLElement[];
        const rects = cards
          .filter((el) => el.offsetWidth > 0 && el.offsetHeight > 0)
          .map((el) => {
            const r = el.getBoundingClientRect();
            return {
              n: el.dataset.n || el.className,
              l: Math.round(r.left),
              t: Math.round(r.top),
              r: Math.round(r.right),
              b: Math.round(r.bottom),
              overflow: el.scrollHeight - el.clientHeight,
            };
          });

        const overlaps: string[] = [];
        for (let i = 0; i < rects.length; i++) {
          for (let j = i + 1; j < rects.length; j++) {
            const a = rects[i],
              b = rects[j];
            if (a.l < b.r - 1 && a.r > b.l + 1 && a.t < b.b - 1 && a.b > b.t + 1) {
              overlaps.push(`${a.n} overlaps ${b.n}`);
            }
          }
        }
        const clipped = rects.filter((x) => x.overflow > 4).map((x) => `${x.n} (+${x.overflow}px)`);

        // Collect chips across default mode and alternate deploy toggle (e.g. AWS-only key-GATE_KEY)
        const seenChips = new Set<string>([...sr.querySelectorAll("[data-c]")].map((el) => (el as HTMLElement).dataset.c!));
        const depBtns = [...sr.querySelectorAll("[data-dep]")] as HTMLButtonElement[];
        for (const btn of depBtns) {
          if (btn.getAttribute("aria-pressed") != "true") {
            btn.click();
            for (const el of sr.querySelectorAll("[data-c]")) seenChips.add((el as HTMLElement).dataset.c!);
          }
        }

        const badSpots: string[] = [];
        for (const row of document.querySelectorAll("tr[data-spot]")) {
          const ids = (row as HTMLElement).dataset.spot!.split(/\s+/).filter(Boolean);
          const anyFound = ids.some((id) => seenChips.has(id));
          if (!anyFound) badSpots.push(ids.join(" "));
        }

        const api = (window as unknown as { __ergaDemoApi?: { durs?: () => Record<string, number> } }).__ergaDemoApi;
        return { missingRoot: false, overlaps, clipped, badSpots, durs: api?.durs?.() ?? null };
      });

      if (res.durs) measuredDurs[v.name] = res.durs;
      for (const e of errors) issues.push({ layer: "L5", code: "CONSOLE_ERROR", where: v.name, message: e });
      if (res.missingRoot) issues.push({ layer: "L5", code: "MISSING_SHADOW_ROOT", where: v.name, message: "#demo has no shadowRoot" });
      for (const o of res.overlaps) issues.push({ layer: "L5", code: "NODE_OVERLAP", where: v.name, message: o });
      for (const c of res.clipped) issues.push({ layer: "L5", code: "NODE_CLIPPED", where: v.name, message: c });
      for (const s of res.badSpots) {
        issues.push({ layer: "L5", code: "BROKEN_DATA_SPOT", where: v.name, message: `tr[data-spot="${s}"] matched 0 chips` });
      }
      await ctx.close();
    }
  } finally {
    if (ownBrowser) await browser.close();
    refServer?.stop();
    server.stop(true);
  }

  return { issues, measuredDurs, uiChecks, plannedUi: [...plannedUi] };
}

function printSummary(ledger: VerificationLedger, domChecked: boolean): void {
  const status = ledger.ok ? "PASS" : "FAIL";
  const parts = [
    ...(ledger.combosChecked ? [`${ledger.combosChecked} combos`, `${ledger.hopsChecked} hops`] : []),
    ...(ledger.gateChecks ? [`${ledger.gateChecks} gate()`] : []),
    ...(ledger.frameChecks ? [`${ledger.frameChecks} frames`] : []),
    ...(ledger.machineChecks ? [`${ledger.machineChecks} machines`] : []),
    ...(ledger.tracesChecked ? [`${ledger.tracesChecked} traces`] : []),
    ...(domChecked ? ["DOM 4 views"] : []),
    ...(ledger.uiChecks ? [`${ledger.uiChecks} UI checks`] : []),
    ...(ledger.elidedCount ? [`${ledger.elidedCount} elided`] : []),
    `${ledger.plannedCount} planned`,
  ];
  console.log(`${status}  ${ledger.id} [${ledger.status}] · ${parts.join(" · ")}`);
  if (ledger.plannedItems.length) {
    console.log(`  planned (${ledger.plannedItems.length}): ${ledger.plannedItems.join(", ")}`);
  }
  for (const iss of ledger.issues) {
    console.log(`  FAIL [${iss.layer} ${iss.code}] ${iss.where}: ${iss.message}`);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const valueFlag = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const htmlPath = valueFlag("--html");
  const statusFlag = valueFlag("--status");
  const flagValues = new Set([htmlPath, statusFlag].filter(Boolean));
  const specArg = args.find((a) => !a.startsWith("-") && !flagValues.has(a));

  if (!specArg && !htmlPath) {
    console.error(
      "Usage: bun run verify-demo [<spec.ts>] [--html <index.html>] [--status proposal|verified] [--no-trace] [--no-ui] [--json]"
    );
    process.exit(2);
  }
  const runTrace = !args.includes("--no-trace");
  const checkUi = !args.includes("--no-ui");
  const asJson = args.includes("--json");

  let ledger: VerificationLedger;
  if (specArg) {
    const mod = (await import(resolve(specArg))) as { default?: DemoSpec };
    if (!mod.default) {
      console.error(`Spec file "${specArg}" must default-export a DemoSpec.`);
      process.exit(2);
    }
    const { verifyDemoSpec } = await import("./verify-demo-core.ts");
    ledger = await verifyDemoSpec(mod.default, { trace: runTrace });
  } else {
    const status: DemoStatus = statusFlag == "verified" ? "verified" : "proposal";
    ledger = {
      id: basename(dirname(resolve(htmlPath!))),
      status,
      ok: true,
      combosChecked: 0,
      hopsChecked: 0,
      gateChecks: 0,
      machineChecks: 0,
      frameChecks: 0,
      tracesChecked: 0,
      uiChecks: 0,
      plannedCount: 0,
      elidedCount: 0,
      resolvedConstants: {},
      plannedItems: [],
      issues: [],
    };
  }

  if (htmlPath) {
    const dom = await verifyDemoDom(htmlPath, { status: ledger.status, checkUi });
    const issues = [...ledger.issues, ...dom.issues];
    const plannedItems = [...new Set([...ledger.plannedItems, ...dom.plannedUi.map((p) => `ui:${p}`)])];
    ledger = {
      ...ledger,
      ok: issues.length == 0,
      uiChecks: dom.uiChecks,
      plannedCount: plannedItems.length,
      plannedItems,
      issues,
    };
  }

  if (asJson) console.log(encodeLedger(ledger));
  else printSummary(ledger, Boolean(htmlPath));
  process.exit(ledger.ok ? 0 : 1);
}
