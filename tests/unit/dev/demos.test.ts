// Repo rule & unit tests for verified architecture demos (dev/demos/*.spec.ts):
// 1. Every permanent architecture spec in dev/demos/ passes Layers 1-4 (static
//    grounding, live gate() + schema + *Step() oracles, lifecycle typestate,
//    and real execution trace conformance).
// 2. Negative tests prove the harness catches every bug class audited in
//    projects/chat-native-bridge/ (premature /llms.txt, unmounted clone write,
//    wrong /oauth/device endpoint, fabricated R2 hop in view_page, silently
//    omitted /api/start, overbroad /bridge/*, stale 12 h TTL, invalid bridge
//    frames, and proposal vs verified planned-tag enforcement).

import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { MARK, WORDMARK } from "../../../shared/logo/logo.ts";
import {
  adaptErgaCssForViewport,
  buildAdaptedViewportCss,
  computeUiSourceHash,
  generateDemoUiScript,
} from "../../../dev/demos/build-demo-ui.ts";
import { decodePng, diffRgba } from "../../../dev/demos/png-diff.ts";
import { evaluateComponentParity, evaluateKitAndPlanned } from "../../../dev/demos/ui-oracle.ts";
import { buildLiveReferenceDoc, type DemoScanComponent } from "../../../dev/demos/ui-ref.ts";
import { verifyDemoSpec } from "../../../dev/demos/verify-demo-core.ts";
import { defineDemo, type DemoSpec } from "../../../dev/demos/demo-spec.ts";

const DEMOS_DIR = resolve(import.meta.dir, "../../../dev/demos");

test("every permanent architecture demo spec in dev/demos/ passes all 4 verification layers", async () => {
  const specFiles = readdirSync(DEMOS_DIR).filter((f) => f.endsWith(".spec.ts"));
  expect(specFiles.length).toBeGreaterThan(0);

  for (const file of specFiles) {
    const mod = (await import(join(DEMOS_DIR, file))) as { default?: DemoSpec };
    expect(mod.default, `${file} must default-export a DemoSpec`).toBeDefined();
    const ledger = await verifyDemoSpec(mod.default!, { trace: true });
    if (!ledger.ok) {
      console.error(
        `Demo verification failed for ${file}:\n` + ledger.issues.map((i) => `  [${i.layer} ${i.code}] ${i.where}: ${i.message}`).join("\n")
      );
    }
    expect(ledger.ok).toBe(true);
    expect(ledger.status).toBe("verified");
    expect(ledger.plannedCount).toBe(0);
    expect(ledger.combosChecked).toBeGreaterThan(0);
    expect(ledger.gateChecks).toBeGreaterThan(0);
    expect(ledger.tracesChecked).toBeGreaterThan(0);
  }
}, 15_000);

test("L3 catches premature GET /llms.txt emitted by an uninstalled Bridge Daemon", async () => {
  const buggy = defineDemo({
    id: "bug-llms",
    title: "Buggy llms.txt",
    status: "proposal",
    matrix: { axes: { mode: ["sso"] } },
    nodes: {
      sbridge: { title: "Bridge", lifecycle: { states: ["absent", "installed"], initial: "absent", canEmit: ["installed"] } },
      edge: { title: "Gate" },
      worker: { title: "Worker" },
    },
    wires: { bridge: { from: "sbridge", to: "edge", proto: "http" } },
    scenes: [
      {
        id: "connect",
        label: "Connect",
        steps: [
          {
            kind: "hop",
            wire: "bridge",
            from: "sbridge",
            to: "worker",
            via: "edge",
            proto: "http",
            method: "GET",
            path: "/llms.txt",
            label: "GET /llms.txt",
          },
        ],
      },
    ],
  });

  const res = await verifyDemoSpec(buggy, { trace: false });
  expect(res.ok).toBe(false);
  expect(res.issues.some((i) => i.layer == "L3" && i.message.includes('sender "sbridge" is in state "absent"'))).toBe(true);
});

test("L3 catches writing to an unmounted Local Yjs Room Clone", async () => {
  const buggy = defineDemo({
    id: "bug-clone",
    title: "Buggy clone write",
    status: "proposal",
    matrix: { axes: { mode: ["sso"] } },
    nodes: {
      sagent: { title: "Agent", lifecycle: { states: ["running"], initial: "running" } },
      sclone: { title: "Clone", lifecycle: { states: ["absent", "mounted"], initial: "absent", canReceive: ["mounted"] } },
    },
    wires: { disk: { from: "sagent", to: "sclone", proto: "fs" } },
    scenes: [
      {
        id: "connect",
        label: "Connect",
        steps: [{ kind: "hop", wire: "disk", from: "sagent", to: "sclone", proto: "fs", label: "write index.html" }],
      },
    ],
  });

  const res = await verifyDemoSpec(buggy, { trace: false });
  expect(res.ok).toBe(false);
  expect(res.issues.some((i) => i.layer == "L3" && i.message.includes('target "sclone" is in state "absent"'))).toBe(true);
});

test("L1 + L2 live gate() oracle catches POST /oauth/device and invalid openPaths", async () => {
  const buggy = defineDemo({
    id: "bug-device",
    title: "Buggy device auth",
    status: "proposal",
    matrix: { axes: { mode: ["sso"], site: ["other"] } },
    nodes: {
      sbridge: { title: "Bridge", lifecycle: { states: ["installed"], initial: "installed" } },
      edge: {
        title: "Gate",
        openPaths: ["/_edge/sign-in", "/oauth/token", "/oauth/device", "/bridge/*"],
        constants: { shellCookieDays: 0.5 },
      },
      worker: { title: "Worker" },
    },
    wires: { bridge: { from: "sbridge", to: "edge", proto: "http" } },
    scenes: [
      {
        id: "connect",
        label: "Connect",
        steps: [
          {
            kind: "hop",
            wire: "bridge",
            from: "sbridge",
            to: "worker",
            via: "edge",
            proto: "http",
            method: "POST",
            path: "/oauth/device",
            authHeader: "none",
            label: "POST /oauth/device",
            gateExpect: { do: "forward", caller: "none" },
          },
        ],
      },
    ],
  });

  const res = await verifyDemoSpec(buggy, { trace: false });
  expect(res.ok).toBe(false);
  const codes = res.issues.map((i) => `${i.layer}:${i.code}`);
  expect(codes).toContain("L1:INVALID_OPEN_PATH"); // /oauth/device
  expect(codes).toContain("L1:OVERBROAD_OPEN_PATH"); // /bridge/*
  expect(codes).toContain("L1:MISSING_OPEN_PATH"); // omitted /oauth/register
  expect(codes).toContain("L1:CONSTANT_DRIFT"); // 12 h != 30 d
  expect(codes).toContain("L1:MISSING_ROUTE"); // POST /oauth/device
  expect(codes).toContain("L2:GATE_ORACLE"); // gate() returns 401, not forward
});

test("L4 real trace conformance catches fabricated R2 hop in view_page and unacknowledged /api/start omission", async () => {
  // 1. Fabricated Document DO -> R2 hop during view_page
  const fabricatedR2 = defineDemo({
    id: "bug-r2",
    title: "Fabricated R2 screenshot",
    status: "proposal",
    matrix: { axes: { mode: ["sso"] } },
    nodes: { doc: { title: "Doc" }, r2: { title: "R2" } },
    wires: { r2: { from: "doc", to: "r2", proto: "r2" } },
    scenes: [
      {
        id: "stream",
        label: "Stream",
        traceId: "chat-native-bridge/stream",
        steps: [
          {
            kind: "hop",
            wire: "r2",
            from: "doc",
            to: "r2",
            proto: "r2",
            label: "store screenshot png",
            traceMatch: { from: "doc", to: "r2", proto: "r2" },
          },
        ],
      },
    ],
  });

  const r2Res = await verifyDemoSpec(fabricatedR2, { trace: true });
  expect(r2Res.ok).toBe(false);
  expect(r2Res.issues.some((i) => i.layer == "L4" && i.message.includes("store screenshot png"))).toBe(true);

  // 2. Omitting GET /d/:id/api/start without declaring it in elided[]
  const omitStart = defineDemo({
    id: "bug-omit-start",
    title: "Silent /api/start omission",
    status: "proposal",
    matrix: { axes: { mode: ["sso"] } },
    nodes: { sbridge: { title: "Bridge" }, doc: { title: "Doc" } },
    wires: { yjs: { from: "sbridge", to: "doc", proto: "ws" } },
    scenes: [
      {
        id: "connect",
        label: "Connect",
        traceId: "chat-native-bridge/connect-oauth",
        elided: [],
        steps: [
          { kind: "hop", wire: "yjs", from: "sbridge", to: "doc", proto: "ws", method: "WS", path: "/d/:id/api/room", label: "WS room" },
        ],
      },
    ],
  });

  const omitRes = await verifyDemoSpec(omitStart, { trace: true });
  expect(omitRes.ok).toBe(false);
  expect(omitRes.issues.some((i) => i.layer == "L4" && i.message.includes("/d/doc1/api/start"))).toBe(true);
}, 15_000);

test("L2 catches malformed bridge frames and wrong *Step() machine expectations; L1 enforces proposal vs verified planned tags", async () => {
  const badFrameAndPlan = defineDemo({
    id: "bug-frame-planned",
    title: "Bad frame and planned in verified",
    status: "verified",
    matrix: { axes: { mode: ["sso"] } },
    nodes: {
      sbridge: { title: "Bridge", planned: true },
      person: { title: "Person" },
    },
    wires: { bridge: { from: "sbridge", to: "person", proto: "ws" } },
    scenes: [
      {
        id: "s1",
        label: "S1",
        steps: [
          {
            kind: "hop",
            wire: "bridge",
            from: "sbridge",
            to: "person",
            proto: "ws",
            label: "bogus frame",
            bridgeFrame: { direction: "fromBridge", frame: { type: "not_a_real_frame" } },
            machineCheck: {
              machine: "updateStep",
              state: { at: "idle", version: "v1" },
              event: { on: "swapped", nextVersion: "v2", bundlePath: "/tmp/b.js", busy: true },
              expectAt: "ready", // wrong: busy: true enters pending_restart!
            },
          },
        ],
      },
    ],
  });

  const res = await verifyDemoSpec(badFrameAndPlan, { trace: false });
  expect(res.ok).toBe(false);
  expect(res.issues.some((i) => i.layer == "L1" && i.code == "PLANNED_IN_VERIFIED")).toBe(true);
  expect(res.issues.some((i) => i.layer == "L2" && i.code == "BRIDGE_SCHEMA")).toBe(true);
  expect(res.issues.some((i) => i.layer == "L2" && i.code == "MACHINE_ORACLE")).toBe(true);

  // Same planned node is accepted and tallied in proposal mode
  const proposal = defineDemo({
    id: "proposal-ok",
    title: "Proposal mode with planned item",
    status: "proposal",
    matrix: { axes: { mode: ["sso"] } },
    nodes: {
      future: { title: "Future Service", planned: true, bindsTo: { files: ["does/not/exist/yet.ts"], planned: true } },
    },
    wires: {},
    scenes: [],
  });
  const propRes = await verifyDemoSpec(proposal, { trace: false });
  expect(propRes.ok).toBe(true);
  expect(propRes.plannedCount).toBe(1);
  expect(propRes.plannedItems).toEqual(["node:future"]);
});

/** Encodes a minimal 8-bit RGBA PNG using the requested filter type (0..4) for pure decoder tests. */
function makeTestPng(width: number, height: number, rgba: Uint8Array, filterType = 0): Uint8Array {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (bytes: Uint8Array) => {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
    return out;
  };
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a),
      pb = Math.abs(p - b),
      pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = filterType;
    for (let x = 0; x < stride; x++) {
      const cur = rgba[y * stride + x];
      const left = x >= 4 ? rgba[y * stride + x - 4] : 0;
      const up = y > 0 ? rgba[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= 4 ? rgba[(y - 1) * stride + x - 4] : 0;
      let enc = cur;
      if (filterType == 1) enc = (cur - left) & 0xff;
      else if (filterType == 2) enc = (cur - up) & 0xff;
      else if (filterType == 3) enc = (cur - ((left + up) >> 1)) & 0xff;
      else if (filterType == 4) enc = (cur - paeth(left, up, upLeft)) & 0xff;
      raw[y * (stride + 1) + 1 + x] = enc;
    }
  }
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [sig, chunk("IHDR", ihdr), chunk("IDAT", new Uint8Array(deflateSync(raw))), chunk("IEND", new Uint8Array(0))];
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

test("adaptErgaCssForViewport preserves specificity, balanced braces, and container breakpoints", () => {
  const sample = `
    :root, :host { --x: 100vw; }
    html.page-dark body .erga-bar { color: #fff; }
    button { font: inherit; color: inherit; }
    ::selection { background: blue; }
    main { min-height: 100vh; }
    @media (max-width: 759.98px) { .erga-bar-l { max-width: 42vw; } }
    @media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --bg: #18181b; } }
    @media print { body > :not(#frame) { display: none !important; } }
  `;
  const adapted = adaptErgaCssForViewport(sample);
  expect(adapted).toContain(".erga-vp { --x: 100cqw; }");
  expect(adapted).toContain(".erga-vp.page-dark .erga-bar { color: #fff; }");
  expect(adapted).toContain(":where(.erga-vp) button { font: inherit; color: inherit; }");
  expect(adapted).toContain(":where(.erga-vp) ::selection { background: blue; }");
  expect(adapted).toContain("@container erga-vp (max-width: 759.98px) { .erga-bar-l { max-width: 42cqw; } }");
  expect(adapted).toContain('@media (prefers-color-scheme: dark) { .erga-vp:not([data-theme="light"]) { --bg: #18181b; } }');
  expect(adapted).not.toContain("@media print");

  // Full live Erga CSS stays syntactically balanced with no leftover :root/:host/vw
  const full = buildAdaptedViewportCss();
  const opens = (full.match(/\{/g) ?? []).length;
  const closes = (full.match(/\}/g) ?? []).length;
  expect(opens).toBe(closes);
  expect(opens).toBeGreaterThan(200);
  expect(full).not.toMatch(/:root\b|:host\b|\b\d+vw\b/);
});

test("generateDemoUiScript outputs valid JS containing current hash and real Erga wordmark/mark", () => {
  const hash = computeUiSourceHash();
  expect(hash).toMatch(/^[0-9a-f]{10}$/);
  const built = generateDemoUiScript();
  expect(built.hash).toBe(hash);
  expect(built.code).toContain(hash);
  expect(built.code).toContain(JSON.stringify(WORDMARK));
  expect(built.code).toContain(JSON.stringify(MARK));
  expect(() => new Function(built.code)).not.toThrow();
});

test("decodePng and diffRgba handle all 5 PNG filter types and detect pixel & size drift", () => {
  const w = 4,
    h = 3;
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = (i * 29) & 0xff;
    rgba[i * 4 + 1] = (i * 53 + 17) & 0xff;
    rgba[i * 4 + 2] = (i * 97 + 41) & 0xff;
    rgba[i * 4 + 3] = 255;
  }
  for (let f = 0; f <= 4; f++) {
    const decoded = decodePng(makeTestPng(w, h, rgba, f));
    expect(decoded.width).toBe(w);
    expect(decoded.height).toBe(h);
    expect(decoded.rgba).toEqual(rgba);
  }
  const base = decodePng(makeTestPng(w, h, rgba, 4));
  expect(diffRgba(base, base).mismatchPixels).toBe(0);

  // Within channelTolerance (4) -> 0 mismatch; outside -> exact count
  const near = new Uint8Array(rgba);
  near[0] = (near[0] + 3) & 0xff;
  expect(diffRgba(base, decodePng(makeTestPng(w, h, near, 0)), { channelTolerance: 4 }).mismatchPixels).toBe(0);

  const changed = new Uint8Array(rgba);
  changed[0] = (changed[0] + 40) & 0xff;
  changed[4] = (changed[4] + 40) & 0xff;
  const diff = diffRgba(base, decodePng(makeTestPng(w, h, changed, 0)), { channelTolerance: 4 });
  expect(diff.sizeMismatch).toBe(false);
  expect(diff.mismatchPixels).toBe(2);
  expect(diff.totalPixels).toBe(12);

  // Size mismatch > 1px
  const taller = decodePng(makeTestPng(w, h + 3, new Uint8Array(w * (h + 3) * 4), 0));
  const sz = diffRgba(base, taller);
  expect(sz.sizeMismatch).toBe(true);
  expect(sz.mismatchRatio).toBe(1);
});

test("L6 pure evaluators catch stale kit, planned-UI status rules, mobile-quick-actions drift, and build canonical reference docs", () => {
  const makeComp = (overrides: Partial<DemoScanComponent>): DemoScanComponent => ({
    idx: 0,
    kind: "breadcrumbs",
    tagged: true,
    inline: false,
    planned: null,
    containerWidth: 1058,
    containerHeight: 600,
    containerBg: "rgb(255, 255, 255)",
    containerBand: "",
    dark: false,
    pageWhite: true,
    editing: false,
    agentOpen: false,
    agentRight: false,
    scale: 1,
    rect: { x: 6, y: 8, width: 240, height: 42 },
    interFontLoaded: true,
    props: {
      crumbs: ["Documents"],
      title: "Plan",
      tree: false,
      treeOpen: false,
      tight: false,
      editor: false,
      brandVisible: true,
      brandHasSpanWrapper: true,
      hasDeprecatedAfterSep: false,
      barHeight: 42,
      brandSvgRelY: 16.41,
      alignItems: "baseline",
    },
    ...overrides,
  });

  // 1. Stale kit hash + planned-UI policy (allowed in proposal, forbidden in verified)
  const plannedComp = makeComp({ planned: "new-bar" });
  const staleProp = evaluateKitAndPlanned(["0000000000"], [plannedComp], {
    viewName: "desktop-light",
    status: "proposal",
    expectedHash: "abc1234567",
  });
  expect(staleProp.issues.map((i) => i.code)).toEqual(["UI_KIT_STALE"]);
  expect(staleProp.activeComps).toEqual([]);
  expect(staleProp.plannedUi).toEqual(["breadcrumbs:new-bar"]);

  const verPlanned = evaluateKitAndPlanned(["abc1234567"], [plannedComp], {
    viewName: "desktop-light",
    status: "verified",
    expectedHash: "abc1234567",
  });
  expect(verPlanned.issues.map((i) => i.code)).toEqual(["PLANNED_UI_IN_VERIFIED"]);

  // 2. Exact mobile-quick-actions drift (-2.86 px wordmark, missing <span>, align-items: center, ::after sep, missing font)
  const driftedBreadcrumbs = makeComp({
    interFontLoaded: false,
    props: {
      crumbs: ["Documents"],
      title: "Plan",
      tree: false,
      treeOpen: false,
      tight: false,
      editor: false,
      brandVisible: true,
      brandHasSpanWrapper: false,
      hasDeprecatedAfterSep: true,
      barHeight: 42,
      brandSvgRelY: 13.55,
      alignItems: "center",
    },
  });
  const refGeom = { width: 240, height: 42, alignItems: "baseline", svgRelY: 16.41, svgWidth: 44.3, avatarWidth: null, avatarHeight: null };
  const driftIssues = evaluateComponentParity(driftedBreadcrumbs, refGeom, "desktop-light:breadcrumbs#0");
  expect(driftIssues.map((i) => i.code)).toEqual([
    "FONT_NOT_LOADED",
    "UI_STRUCTURE_DRIFT",
    "UI_STRUCTURE_DRIFT",
    "UI_GEOMETRY_DRIFT",
    "UI_STYLE_DRIFT",
  ]);
  expect(driftIssues.some((i) => i.message.includes("-2.86px"))).toBe(true);

  // Clean real-matching breadcrumb produces 0 issues
  expect(evaluateComponentParity(makeComp({}), refGeom, "desktop-light:breadcrumbs#0")).toEqual([]);

  // 3. Agent pane legacy Stop button + wrong voice dimensions, and incomplete style-bar
  const badAgent = makeComp({
    kind: "agent-pane",
    props: { hasStopButton: true, open: true, glassWidth: 380, glassHeight: 500, fabSvgWidth: null, voiceWidth: 28, voiceHeight: 28 },
  });
  expect(evaluateComponentParity(badAgent, null, "desktop-light:agent-pane#1").map((i) => i.code)).toEqual([
    "UI_STRUCTURE_DRIFT",
    "UI_GEOMETRY_DRIFT",
  ]);
  const badStyleBar = makeComp({
    kind: "style-bar",
    props: { controlCount: 5, hasTypeButton: false, hasCommentButton: false, barWidth: 160, barHeight: 36 },
  });
  expect(evaluateComponentParity(badStyleBar, null, "desktop-light:style-bar#2").map((i) => i.code)).toEqual(["UI_STRUCTURE_DRIFT"]);

  // 4. Canonical reference HTML uses real WORDMARK wrapped in <span>, real <span class="erga-sep">, real FAB MARK, and 7-control style-bar
  const refDoc = buildLiveReferenceDoc(makeComp({}), 43210);
  expect(refDoc.html).toContain(`<span>${WORDMARK}</span>`);
  expect(refDoc.html).toContain('<span class="erga-sep" aria-hidden="true">›</span>');
  const qbRef = buildLiveReferenceDoc(
    makeComp({
      kind: "quick-bar",
      props: {
        actions: ["full", "edit", "docs"],
        hasAccount: true,
        accountSignedOut: false,
        accountInitial: "A",
        accountColor: "#e5730b",
        editing: false,
        hasEditGroup: false,
      },
    }),
    43210
  );
  expect(qbRef.html).toContain('class="erga-view-buttons');
  expect(qbRef.html).toContain('class="erga-account-btn"');
  const agentRef = buildLiveReferenceDoc(
    makeComp({
      kind: "agent-pane",
      props: { open: false, modelText: "Claude Sonnet", hasPicker: true, local: false, disconnected: false, busy: false, hasVoice: true },
    }),
    43210
  );
  expect(agentRef.html).toContain(MARK);
  const sbRef = buildLiveReferenceDoc(makeComp({ kind: "style-bar", props: { blockLabel: "T", activeStyles: ["strong"] } }), 43210);
  expect(sbRef.html).toContain('data-act=\\"comment\\"');
  expect(sbRef.inShadowHost).toBe("#ref-host");
});
