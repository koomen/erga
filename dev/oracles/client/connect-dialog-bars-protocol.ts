// Oracles for client/common/{connect-dialog,agent-prompt,quick,bars}.ts:
//   1. `client.common.connect-dialog` (`connect-dialog.ts`, `agent-prompt.ts`): differential real-vs-toy for
//      `connectStep`, `bridgePrompt`/`tokenPrompt`/`agentPrompt`, and full shadow-DOM `mountConnectDialog` coverage.
//   2. `client.common.bars-and-quick` (`quick.ts`, `bars.ts`): differential real-vs-toy for `barEdge`, `mountQuick`
//      phone `.tight` & `--nav-room` rAF coalescing & editor-ready yield, and `mountBars` metadata wiring.
// Imported by dev/oracles/client/client-machines.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { AGENT_CONNECTED, agentPrompt, CONNECT_AGENT } from "../../../client/common/agent-prompt.ts";
import { mountBars } from "../../../client/common/bars.ts";
import {
  bridgePrompt,
  CONNECT_CLOSED,
  type ConnectEvent,
  type ConnectState,
  connectStep,
  HOURS,
  mountConnectDialog,
  tokenPrompt,
} from "../../../client/common/connect-dialog.ts";
import { barEdge, mountQuick } from "../../../client/common/quick.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import { checkEq, type Ev, FakeDocument, flush, makeStubGlobals, mk, NodeEl } from "./connect-quick-dom.ts";

// ============================================================================
// Law 1: client/common/connect-dialog.ts + client/common/agent-prompt.ts
// ============================================================================

const ConnectEvSchema = Schema.Union([
  Schema.Struct({ t: Schema.Literal("way"), way: Schema.Literals(["bridge", "mcp", "token"]) }),
  Schema.Struct({ t: Schema.Literal("hours"), hours: Schema.Literals([1, 12, 24, 168]) }),
  Schema.Struct({ t: Schema.Literal("copied"), way: Schema.Literals(["bridge", "mcp", "token"]) }),
  Schema.Struct({ t: Schema.Literal("closed") }),
]);
const ConnectHistorySchema = Schema.Struct({
  events: Schema.Array(ConnectEvSchema).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
});
type ConnectHistory = typeof ConnectHistorySchema.Type;

function toyConnectStep(s: ConnectState, ev: ConnectEvent): ConnectState {
  if (ev.t == "way") return { ...s, open: s.open == ev.way ? null : ev.way, waiting: false };
  if (ev.t == "hours") return { ...s, hours: ev.hours };
  if (ev.t == "copied") return { ...s, waiting: ev.way == "bridge" };
  return { open: null, hours: s.hours, waiting: false };
}

function driveConnect(h: ConnectHistory, fn: typeof connectStep): ConnectState[] {
  let s = CONNECT_CLOSED;
  return h.events.map((ev) => (s = fn(s, ev)));
}

async function runConnectDialogDomCheck(): Promise<string[]> {
  const bad: string[] = [];
  const doc = new FakeDocument();
  const winEl = new NodeEl("window");
  const selectedNodes: NodeEl[] = [];
  let clipWriteOk = true;
  let clipWriteTextOk = true;
  const writtenBlobs: { type: string; text: string }[] = [];
  const writtenTexts: string[] = [];
  const fetchCalls: { url: string; method: string; contentType: string; body: Record<string, unknown> }[] = [];
  let nextTokenResp: () => Response | Promise<Response> = () =>
    new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "x-erga-token": "tok_secret_123" } });

  const stubs = makeStubGlobals([
    "Document",
    "document",
    "window",
    "location",
    "navigator",
    "fetch",
    "getSelection",
    "addEventListener",
    "ClipboardItem",
    "setTimeout",
    "clearTimeout",
  ]);
  stubs.set("Document", FakeDocument);
  stubs.set("document", doc);
  stubs.set("window", winEl);
  stubs.set("location", {
    origin: "https://erga.example.com",
    pathname: "/alice/notes/sub",
    search: "",
    href: "https://erga.example.com/alice/notes/sub",
  });
  stubs.set("addEventListener", (t: string, fn: (e: Ev) => void) => winEl.addEventListener(t, fn));
  stubs.set("getSelection", () => ({ selectAllChildren: (n: NodeEl) => selectedNodes.push(n) }));
  class FakeClipboardItem {
    items: Record<string, Promise<Blob>>;
    constructor(items: Record<string, Promise<Blob>>) {
      this.items = items;
    }
  }
  stubs.set("ClipboardItem", FakeClipboardItem);
  const fakeClipboard: { write?: (items: FakeClipboardItem[]) => Promise<void>; writeText: (t: string) => Promise<void> } = {
    write: async (items) => {
      const blob = await items[0].items["text/plain"];
      if (!clipWriteOk) throw new Error("write denied");
      writtenBlobs.push({ type: blob.type, text: await blob.text() });
    },
    writeText: async (t) => {
      if (!clipWriteTextOk) throw new Error("writeText denied");
      writtenTexts.push(t);
    },
  };
  stubs.set("navigator", { clipboard: fakeClipboard });
  stubs.set("fetch", async (url: string, init?: RequestInit) => {
    const hdrs = (init?.headers ?? {}) as Record<string, string>;
    fetchCalls.push({
      url: String(url),
      method: String(init?.method ?? ""),
      contentType: String(hdrs["Content-Type"] ?? hdrs["content-type"] ?? ""),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    return nextTokenResp();
  });
  stubs.set("setTimeout", () => 1);
  stubs.set("clearTimeout", () => {});

  try {
    // 1) Pure prompts & constants
    checkEq(
      bad,
      "prompts-and-constants",
      [
        CONNECT_AGENT,
        AGENT_CONNECTED,
        HOURS,
        agentPrompt("/alice/notes"),
        agentPrompt("/alice/notes", "https://custom.example.com"),
        bridgePrompt("https://erga.example.com", "/alice/notes/page1"),
        bridgePrompt("https://erga.example.com", null, "https://dl.example.com/install.sh"),
        tokenPrompt({ origin: "https://erga.example.com", address: "/alice/notes/p1", token: "T", scope: "document", hours: 24 }),
        tokenPrompt({ origin: "https://erga.example.com", address: "/", token: "T", scope: "documents", hours: 48 }),
        tokenPrompt({ origin: "https://erga.example.com", address: "/admin", token: "T", scope: "admin", hours: 1 }),
      ],
      [
        "erga:connect-agent",
        "erga:agent-connected",
        [
          [1, "1 hour"],
          [12, "12 hours"],
          [24, "1 day"],
          [168, "7 days"],
        ],
        "Add Erga's MCP server, https://erga.example.com/mcp (in Claude Code: claude mcp add --transport http erga https://erga.example.com/mcp), then open https://erga.example.com/alice/notes.",
        "Add Erga's MCP server, https://custom.example.com/mcp (in Claude Code: claude mcp add --transport http erga https://custom.example.com/mcp), then open https://custom.example.com/alice/notes.",
        "Connect to this Erga document with the Erga Bridge:\ncurl -fsSL https://erga.example.com/bridge/install.sh | sh\nerga-bridge connect https://erga.example.com/alice/notes",
        "Connect to Erga with the Erga Bridge:\ncurl -fsSL https://dl.example.com/install.sh | sh\nerga-bridge connect --server https://erga.example.com",
        "Use Erga's API to work on https://erga.example.com/alice/notes.\nHeader: Authorization: Bearer T (valid 1 day)\nGET https://erga.example.com/api/tools lists tools; POST https://erga.example.com/api/tools/<name> runs one.",
        "Use Erga's API to work on my documents at https://erga.example.com.\nHeader: Authorization: Bearer T (valid 48 hours)\nGET https://erga.example.com/api/tools lists tools; POST https://erga.example.com/api/tools/<name> runs one.",
        "Use Erga's API at https://erga.example.com, with my admin access.\nHeader: Authorization: Bearer T (valid 1 hour)\nGET https://erga.example.com/api/tools lists tools; POST https://erga.example.com/api/tools/<name> runs one.",
      ]
    );

    // 2) Document scope (<meta name="erga-doc">), #agent present, dark mode, shadow DOM, all 3 ways text & prompts
    const docMeta = mk("meta", { attrs: { name: "erga-doc" }, content: "doc-42" });
    doc.head.append(docMeta);
    doc.documentElement.classList.add("page-dark");
    const agentEl = mk("div", { id: "agent" });
    doc.body!.append(agentEl);
    const openBtn = mk("button");
    doc.body!.append(openBtn);
    const dlgApi = mountConnectDialog({
      button: openBtn as unknown as HTMLElement,
      root: doc as unknown as Document,
      address: () => "/alice/notes/p2",
      tokens: true,
    });
    const host = doc.body!.querySelector("erga-connect")!;
    const sr = host.shadowRoot!;
    const dialog = sr.querySelector("dialog")!;

    openBtn.dispatch("click");
    // Second open() while already open is a no-op
    doc.documentElement.classList.remove("page-dark");
    dlgApi.open();
    const bridgeHead = sr.querySelector('[data-way="bridge"] .head')!;
    const mcpHead = sr.querySelector('[data-way="mcp"] .head')!;
    const tokHead = sr.querySelector('[data-way="token"] .head')!;
    checkEq(
      bad,
      "host-shadow-copy-and-open-guard",
      [
        host.styles.get("display"),
        host.shadowMode,
        openBtn.getAttribute("aria-haspopup"),
        dialog.open,
        host.classList.contains("dark"),
        bridgeHead.fullText().includes("Use the Erga Bridge") && bridgeHead.fullText().includes("agent pane"),
        mcpHead.fullText().includes("Connect via MCP") && mcpHead.fullText().includes("stateless MCP"),
        tokHead.fullText().includes("Connect via token") && tokHead.fullText().includes("temporary edit token"),
      ],
      [{ value: "contents", priority: "important" }, "open", "dialog", true, true, true, true, true]
    );

    // Bridge way: open sets aria-expanded="true", .open, detail.hidden=false; copy uses ClipboardItem("text/plain") & shows .wait
    bridgeHead.dispatch("click");
    const bridgeOpenSnap = [
      bridgeHead.getAttribute("aria-expanded"),
      sr.querySelector('[data-way="bridge"]')!.classList.contains("open"),
      sr.querySelector('[data-way="bridge"] .detail')!.hidden,
      sr.querySelector('[data-way="bridge"] pre')!.textContent.includes("erga-bridge connect https://erga.example.com/alice/notes"),
    ];
    sr.querySelector('[data-way="bridge"] .copy')!.dispatch("click");
    await flush();
    checkEq(
      bad,
      "bridge-open-and-clipboard-item-copy",
      [
        bridgeOpenSnap,
        writtenBlobs[0]?.type.startsWith("text/plain"),
        writtenBlobs[0]?.text.includes("erga-bridge connect https://erga.example.com/alice/notes"),
        sr.querySelector('[data-way="bridge"] .wait')!.hidden,
      ],
      [[true.toString(), true, false, true], true, true, false]
    );

    // MCP way: open renders agentPrompt, copy copies agentPrompt (and clears bridge open & wait, keeps status empty), second click closes
    mcpHead.dispatch("click");
    const mcpPre = sr.querySelector('[data-way="mcp"] pre')!.textContent;
    const mcpStatus = sr.querySelector('[data-way="mcp"] .status')!;
    sr.querySelector('[data-way="mcp"] .copy')!.dispatch("click");
    const mcpStatusDuring = mcpStatus.textContent;
    await flush();
    const mcpStatusAfter = mcpStatus.textContent;
    mcpHead.dispatch("click");
    const allDetailsHidden = sr.querySelectorAll(".detail").every((d) => d.hidden);
    checkEq(
      bad,
      "mcp-way-prompt-and-copy",
      [
        mcpPre == agentPrompt("/alice/notes/p2", "https://erga.example.com"),
        writtenBlobs[1]?.text == mcpPre,
        sr.querySelector('[data-way="bridge"] .wait')!.hidden,
        mcpStatusDuring,
        mcpStatusAfter,
        allDetailsHidden,
      ],
      [true, true, true, "", "", true]
    );

    // Token way: placeholder "<a new token>", select default "12", change hours -> 24, ClipboardItem write fail -> writeText fallback
    tokHead.dispatch("click");
    const tokSel = sr.querySelector('[data-way="token"] select')!;
    const tokCopy = sr.querySelector('[data-way="token"] .copy')!;
    const tokStatus = sr.querySelector('[data-way="token"] .status')!;
    const tokInitSnap = [tokSel.value, sr.querySelector('[data-way="token"] pre')!.textContent.includes("<a new token>")];
    tokSel.value = "24";
    tokSel.dispatch("change");
    clipWriteOk = false;
    const beforeTokMs = Date.now();
    tokCopy.dispatch("click");
    tokCopy.dispatch("click"); // double-click guard
    const makingText = tokStatus.textContent;
    await flush();
    checkEq(
      bad,
      "token-copy-writeText-fallback-and-header-only",
      [
        tokInitSnap,
        makingText,
        fetchCalls.length,
        fetchCalls[0]?.url,
        fetchCalls[0]?.method,
        fetchCalls[0]?.contentType,
        fetchCalls[0]?.body.label,
        fetchCalls[0]?.body.scope,
        fetchCalls[0]?.body.doc,
        Date.parse(String(fetchCalls[0]?.body.expires)) >= beforeTokMs + 24 * 3_600_000 - 1000,
        writtenTexts[0]?.includes("Authorization: Bearer tok_secret_123 (valid 1 day)"),
        tokStatus.textContent,
      ],
      [
        ["12", true],
        "Making a token…",
        1,
        "/tokens/new",
        "POST",
        "application/json",
        "Connect an agent",
        "document",
        "doc-42",
        true,
        true,
        "Settings lists the token, with Revoke.",
      ]
    );

    // ClipboardItem undefined & clipboard.write undefined both fall back cleanly to writeText
    stubs.set("ClipboardItem", undefined);
    tokCopy.dispatch("click");
    await flush();
    stubs.set("ClipboardItem", FakeClipboardItem);
    const origWrite = fakeClipboard.write;
    fakeClipboard.write = undefined;
    tokCopy.dispatch("click");
    await flush();
    fakeClipboard.write = origWrite;
    checkEq(bad, "copyLater-without-clipboardItem-or-write", writtenTexts.length, 3);

    // Token errors: missing header, !r.ok with body.error, !body.ok, network reject
    for (const [label, fn, expectSub] of [
      ["missing-hdr", () => new Response(JSON.stringify({ ok: true }), { status: 200 }), "Couldn't reach the server"],
      ["http-err", () => new Response(JSON.stringify({ error: "Rate limited" }), { status: 429 }), "Rate limited"],
      [
        "ok-false",
        () => new Response(JSON.stringify({ ok: false, error: "Denied" }), { status: 200, headers: { "x-erga-token": "t" } }),
        "Denied",
      ],
      ["net-err", () => Promise.reject(new Error("down")), "Couldn't reach the server"],
    ] as const) {
      nextTokenResp = fn;
      tokCopy.dispatch("click");
      await flush();
      checkEq(
        bad,
        `token-err-${label}`,
        [tokStatus.textContent.includes(expectSub), tokStatus.classList.contains("error"), selectedNodes.length],
        [true, true, 0]
      );
    }

    // Clipboard totally unavailable -> byHand puts real prompt in <pre> and selects it
    nextTokenResp = () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "x-erga-token": "tok_manual_9" } });
    clipWriteTextOk = false;
    tokCopy.dispatch("click");
    await flush();
    checkEq(
      bad,
      "byHand-selects-prompt",
      [
        sr.querySelector('[data-way="token"] pre')!.textContent.includes("tok_manual_9"),
        selectedNodes.length,
        tokStatus.textContent.includes("Couldn't reach the clipboard"),
      ],
      [true, 1, true]
    );

    // Close button, keydown stopPropagation, backdrop click, CONNECT_AGENT, AGENT_CONNECTED
    const kd = dialog.dispatch("keydown", { key: "Escape" });
    dialog.dispatch("click", { target: tokHead });
    const innerStillOpen = dialog.open;
    sr.querySelector(".close")!.dispatch("click");
    const afterCloseBtn = [dialog.open, tokStatus.textContent];
    winEl.dispatch(CONNECT_AGENT);
    dialog.dispatch("click", { target: dialog });
    const afterBackdrop = dialog.open;
    winEl.dispatch(CONNECT_AGENT);
    winEl.dispatch(AGENT_CONNECTED);
    checkEq(
      bad,
      "dialog-close-and-events",
      [kd.stopped, innerStillOpen, afterCloseBtn, afterBackdrop, dialog.open],
      [true, true, [false, ""], false, false]
    );

    // 3) Documents scope (no meta erga-doc, no #agent) + Admin scope (admin: true) + ShadowRoot dark host + pastedTokens=false + tokens=false
    doc.head.children = [];
    doc.body!.children = [];
    clipWriteTextOk = true;
    const shadowHost = mk("div", { className: "page-dark" });
    const shadowRoot = shadowHost.attachShadow({ mode: "open" });
    const btnDocs = mk("button");
    doc.body!.append(btnDocs);
    mountConnectDialog({
      button: btnDocs as unknown as HTMLElement,
      root: shadowRoot as unknown as ShadowRoot,
      address: () => "/",
      tokens: true,
    });
    const hDocs = doc.body!.querySelectorAll("erga-connect").at(-1)!;
    btnDocs.dispatch("click");
    hDocs.shadowRoot!.querySelector('[data-way="bridge"] .head')!.dispatch("click");
    hDocs.shadowRoot!.querySelector('[data-way="bridge"] .copy')!.dispatch("click");
    hDocs.shadowRoot!.querySelector('[data-way="token"] .head')!.dispatch("click");
    hDocs.shadowRoot!.querySelector('[data-way="token"] .copy')!.dispatch("click");
    await flush();
    const docsCall = fetchCalls.at(-1)!;

    const btnAdmin = mk("button");
    doc.body!.append(btnAdmin);
    mountConnectDialog({
      button: btnAdmin as unknown as HTMLElement,
      root: doc as unknown as Document,
      address: () => "/admin",
      tokens: true,
      admin: true,
    });
    const hAdmin = doc.body!.querySelectorAll("erga-connect").at(-1)!;
    hAdmin.shadowRoot!.querySelector('[data-way="token"] .head')!.dispatch("click");
    hAdmin.shadowRoot!.querySelector('[data-way="token"] .copy')!.dispatch("click");
    await flush();
    const adminCall = fetchCalls.at(-1)!;

    const btnNoPasted = mk("button");
    const btnNoPastedNoTok = mk("button");
    const btnNoTok = mk("button");
    doc.body!.append(btnNoPasted, btnNoPastedNoTok, btnNoTok);
    mountConnectDialog({
      button: btnNoPasted as unknown as HTMLElement,
      root: doc as unknown as Document,
      address: () => "/",
      tokens: true,
      pastedTokens: false,
    });
    const hNoPasted = doc.body!.querySelectorAll("erga-connect").at(-1)!;
    mountConnectDialog({
      button: btnNoPastedNoTok as unknown as HTMLElement,
      root: doc as unknown as Document,
      address: () => "/",
      tokens: false,
      pastedTokens: false,
    });
    const hNoPastedNoTok = doc.body!.querySelectorAll("erga-connect").at(-1)!;
    mountConnectDialog({ button: btnNoTok as unknown as HTMLElement, root: doc as unknown as Document, address: () => "/", tokens: false });
    const hNoTok = doc.body!.querySelectorAll("erga-connect").at(-1)!;
    const disHead = hNoTok.shadowRoot!.querySelector('[data-way="token"] .head')!;
    disHead.dispatch("click");

    // When document.body is null, mounts onto document.documentElement
    const noBodyDoc = new FakeDocument();
    noBodyDoc.body = null;
    stubs.set("document", noBodyDoc);
    mountConnectDialog({
      button: mk("button") as unknown as HTMLElement,
      root: noBodyDoc as unknown as Document,
      address: () => "/",
      tokens: false,
    });
    const mountedOnDocEl = noBodyDoc.documentElement.querySelector("erga-connect") != null;
    stubs.set("document", doc);

    checkEq(
      bad,
      "documents-admin-shadowDark-and-gating",
      [
        hDocs.classList.contains("dark"),
        hDocs.shadowRoot!.querySelector('[data-way="bridge"] pre')!.textContent.includes("--server https://erga.example.com"),
        hDocs.shadowRoot!.querySelector('[data-way="bridge"] .wait')!.hidden,
        hDocs.shadowRoot!.querySelector('[data-way="token"] .head')!.fullText().includes("temporary token for your documents"),
        [docsCall.body.scope, "doc" in docsCall.body],
        hAdmin.shadowRoot!.querySelector('[data-way="token"] .head')!.fullText().includes("temporary admin token"),
        [adminCall.body.scope, "doc" in adminCall.body],
        hNoPasted.shadowRoot!.querySelector('[data-way="token"]'),
        hNoPastedNoTok.shadowRoot!.querySelector('[data-way="token"]'),
        mountedOnDocEl,
        [
          disHead.getAttribute("aria-disabled"),
          disHead.fullText().includes("Sign in to make a token."),
          hNoTok.shadowRoot!.querySelector('[data-way="token"] .detail')!.hidden,
        ],
      ],
      [true, true, true, true, ["documents", false], true, ["admin", false], null, null, true, ["true", true, true]]
    );
  } finally {
    stubs.restore();
  }
  return bad;
}

defineOracle<ConnectHistory, ConnectHistory, { states: ConnectState[]; domFailures: string[] }>({
  id: "client.common.connect-dialog",
  owns: ["client/common/connect-dialog.ts", "client/common/agent-prompt.ts"],
  law: {
    id: "client.common.connect-dialog.law",
    statement:
      "connectStep matches its reference model, bridgePrompt/tokenPrompt/agentPrompt format exact prompts, and mountConnectDialog enforces pastedTokens/tokens gating, all three scopes, header-only token creation, clipboard fallbacks/byHand selection, and event lifecycle.",
    authority: "client/common/connect-dialog.ts",
  },
  arbitrary: Arbitrary.schema(ConnectHistorySchema),
  histories: {
    fixed: [
      {
        name: "way-hours-copy-close-sequence",
        history: {
          events: [
            { t: "way", way: "bridge" },
            { t: "copied", way: "bridge" },
            { t: "way", way: "token" },
            { t: "hours", hours: 24 },
            { t: "copied", way: "token" },
            { t: "closed" },
            { t: "way", way: "mcp" },
            { t: "way", way: "mcp" },
          ],
        },
      },
    ],
    fixedSeeds: [791, 792],
    runs: 20,
  },
  model: (h) => ({ states: driveConnect(h, toyConnectStep), domFailures: [] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, obs) => {
        const domFailures = h.events.length == 8 && h.events[0].t == "way" ? await runConnectDialogDomCheck() : [];
        obs("out", { states: driveConnect(h, connectStep), domFailures });
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: async (h, obs) => obs("out", { states: driveConnect(h, toyConnectStep), domFailures: [] }),
    },
  ],
  check: (_h, trace, expected) => {
    const out = trace.find((o: Observation) => o.checkpoint == "out")?.value as
      | { states: ConnectState[]; domFailures: string[] }
      | undefined;
    if (!out) return violation("client.common.connect-dialog.law", "out", "missing out");
    if (out.domFailures.length)
      return violation("client.common.connect-dialog.law", "out", out.domFailures.join("; "), { actual: out.domFailures, expected: [] });
    return differs("client.common.connect-dialog.law", "out", out.states, expected.states, "connectStep diverged") ?? pass;
  },
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  calibrations: [
    {
      name: "catches-hours-lost-on-close",
      law: "client.common.connect-dialog.law",
      difference: /diverged/,
      history: "way-hours-copy-close-sequence",
      corrupt: (t) =>
        t.map((o) =>
          o.checkpoint == "out" ? { ...o, value: { ...(o.value as object), states: [{ open: null, hours: 12, waiting: false }] } } : o
        ),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: client/common/quick.ts + client/common/bars.ts
// ============================================================================

const BarEdgeSchema = Schema.Struct({
  barLeft: Schema.Literals([200, 320, 600]),
  markWidth: Schema.Literals([0, 24]),
  stackWidth: Schema.Literals([0, 48, 80]),
});
type BarEdgeCase = typeof BarEdgeSchema.Type;

function toyBarEdge(c: BarEdgeCase): number {
  const mark = c.markWidth ? 24 : 0;
  return c.barLeft - mark - (c.stackWidth ? c.stackWidth + (mark ? 10 : 12) : 0);
}

function realBarEdge(c: BarEdgeCase): number {
  const bar = mk("div", {}, [mk("div", { className: "save-state" })]);
  bar.rectLeft = c.barLeft;
  bar.children[0].offsetWidth = c.markWidth;
  const stack = c.stackWidth ? mk("div", { data: { w: String(c.stackWidth) } }) : null;
  return barEdge(bar as unknown as HTMLElement, stack as unknown as HTMLElement | null);
}

async function runBarsAndQuickDomCheck(): Promise<string[]> {
  const bad: string[] = [];
  const doc = new FakeDocument();
  const winEl = new NodeEl("window");
  const rafs: (() => void)[] = [];
  let isPhone = true;
  const mqListeners: (() => void)[] = [];
  const resizeCbs: (() => void)[] = [];
  const mutCbs: (() => void)[] = [];
  const observedResizes: NodeEl[] = [];
  const observedMuts: { target: NodeEl; opts: unknown }[] = [];

  const stubs = makeStubGlobals([
    "Document",
    "document",
    "window",
    "location",
    "matchMedia",
    "ResizeObserver",
    "MutationObserver",
    "requestAnimationFrame",
    "addEventListener",
  ]);
  stubs.set("Document", FakeDocument);
  stubs.set("document", doc);
  stubs.set("window", winEl);
  stubs.set("location", {
    origin: "https://erga.example.com",
    pathname: "/alice/doc",
    search: "",
    href: "https://erga.example.com/alice/doc",
  });
  stubs.set("addEventListener", (t: string, fn: (e: Ev) => void) => winEl.addEventListener(t, fn));
  stubs.set("requestAnimationFrame", (fn: () => void) => (rafs.push(fn), rafs.length));
  stubs.set("matchMedia", (q: string) => ({
    query: q,
    get matches() {
      return isPhone;
    },
    addEventListener: (_t: string, fn: () => void) => mqListeners.push(fn),
  }));
  stubs.set(
    "ResizeObserver",
    class {
      cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
        resizeCbs.push(cb);
      }
      observe(el: NodeEl) {
        observedResizes.push(el);
      }
    }
  );
  stubs.set(
    "MutationObserver",
    class {
      cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
        mutCbs.push(cb);
      }
      observe(target: NodeEl, opts: unknown) {
        observedMuts.push({ target, opts });
      }
    }
  );

  try {
    // 1) Phone tight toggle, backW caching, span overflow, staying tight while parts+backW > room, then untightening when room grows
    const back = mk("a", { className: "erga-crumb" });
    back.offsetWidth = 80;
    const sep = mk("span", { className: "erga-sep" });
    sep.offsetWidth = 10;
    const titleSpan = mk("span");
    titleSpan.offsetWidth = 100;
    titleSpan.scrollWidth = 150;
    const here = mk("span", { className: "erga-here" }, [titleSpan]);
    here.offsetWidth = 100;
    const nav = mk("nav", { className: "erga-crumbs" }, [back, sep, here]);
    nav.rectLeft = 10;
    nav.clientWidth = 200;
    nav.scrollWidth = 200;
    const bar = mk("div", { className: "erga-view-buttons" }, [mk("button", { className: "erga-agent-share" })]);
    bar.rectLeft = 220;
    const acc = mk("div", {
      className: "erga-account",
      data: { ergaAccount: "in", ergaPastedTokens: "0", ergaBridgeInstall: "https://dl.example.com/b.sh" },
    });
    doc.head.append(mk("meta", { attrs: { name: "erga-address" }, content: "/alice/from-meta" }));
    doc.body!.append(nav, bar, acc);

    mountBars(doc as unknown as Document, doc.body as unknown as HTMLElement);
    const tightSnap = [nav.style.getPropertyValue("--nav-room"), nav.classList.contains("tight"), nav.dataset.backW];

    // While already tight: back=0, sep=0 (CSS hides them), so parts = 16 + backW(90) + 100 + 50 = 256 > 250 -> stays tight!
    back.offsetWidth = 0;
    sep.offsetWidth = 0;
    bar.rectLeft = 268; // room = 268 - 10 - 8 = 250
    nav.dispatch("transitionend");
    rafs.splice(0).forEach((fn) => fn());
    const staysTightAt250 = nav.classList.contains("tight");

    // Room grows to 300 > 256 -> untightens! Boundary: scrollWidth == clientWidth + 1 stays untight; +2 becomes tight!
    bar.rectLeft = 318; // room = 300
    nav.scrollWidth = 201;
    winEl.dispatch("resize");
    rafs.splice(0).forEach((fn) => fn());
    const untightAt300 = nav.classList.contains("tight");

    nav.scrollWidth = 202;
    resizeCbs[0]?.();
    rafs.splice(0).forEach((fn) => fn());
    const tightByScroll = nav.classList.contains("tight");

    // back.hidden = true removes .tight even on phone
    back.hidden = true;
    mqListeners[0]?.();
    resizeCbs[0]?.();
    const coalescedRafs = rafs.length;
    rafs.splice(0).forEach((fn) => fn());
    const hiddenBackUntight = nav.classList.contains("tight");

    // Room clamps at 0 when barLeft < navLeft + 8
    back.hidden = false;
    isPhone = false;
    bar.rectLeft = 5;
    resizeCbs[0]?.();
    rafs.splice(0).forEach((fn) => fn());
    const clampedZero = [nav.style.getPropertyValue("--nav-room"), nav.classList.contains("tight")];

    // Editor-ready yield: ONLY erga-editing alone still updates; BOTH erga-editing + erga-editor-ready yields
    doc.body!.classList.add("erga-editing");
    bar.rectLeft = 100;
    mutCbs[0]?.();
    rafs.splice(0).forEach((fn) => fn());
    const editingOnlyRoom = nav.style.getPropertyValue("--nav-room");

    doc.body!.classList.add("erga-editor-ready");
    bar.rectLeft = 500;
    mutCbs[0]?.();
    rafs.splice(0).forEach((fn) => fn());
    const yieldedRoom = nav.style.getPropertyValue("--nav-room");

    const host = doc.body!.querySelector("erga-connect")!;
    host.shadowRoot!.querySelector('[data-way="bridge"] .head')!.dispatch("click");
    const bridgePre = host.shadowRoot!.querySelector('[data-way="bridge"] pre')!.textContent;
    host.shadowRoot!.querySelector('[data-way="mcp"] .head')!.dispatch("click");
    const mcpMetaPre = host.shadowRoot!.querySelector('[data-way="mcp"] pre')!.textContent;

    checkEq(
      bad,
      "mountQuick-and-mountBars-wiring",
      [
        tightSnap,
        staysTightAt250,
        untightAt300,
        tightByScroll,
        coalescedRafs,
        hiddenBackUntight,
        clampedZero,
        editingOnlyRoom,
        yieldedRoom,
        host.shadowRoot!.querySelector('[data-way="token"]'),
        bridgePre.includes("https://dl.example.com/b.sh"),
        mcpMetaPre.includes("/alice/from-meta"),
        observedMuts[0]?.opts,
      ],
      [
        ["202px", true, "90"],
        true,
        false,
        true,
        1,
        false,
        ["0px", false],
        "82px",
        "82px",
        null,
        true,
        true,
        { attributes: true, attributeFilter: ["class"] },
      ]
    );

    // 2) mountQuick with stack: desktop subtracts stack, phone ignores stack, observes document.body when o.on omitted,
    //    handles .nav-back / .nav-title (no sep, non-overflow span, bw==0) & missing back; barEdge with missing save-state/data-w
    const nav2Back = mk("a", { className: "nav-back" });
    nav2Back.offsetWidth = 0;
    const nav2Span = mk("span");
    nav2Span.offsetWidth = 60;
    nav2Span.scrollWidth = 50; // scrollWidth <= offsetWidth -> adds 0
    const nav2Title = mk("span", { className: "nav-title" }, [nav2Span]);
    nav2Title.offsetWidth = 60;
    const nav2 = mk("nav", {}, [nav2Back, nav2Title]);
    nav2.rectLeft = 0;
    const bar2 = mk("div", { className: "erga-view-buttons" });
    bar2.rectLeft = 300;
    const stack = mk("div", { data: { w: "50" } });
    isPhone = false;
    mountQuick({ nav: nav2 as unknown as HTMLElement, bar: bar2 as unknown as HTMLElement, stack: stack as unknown as HTMLElement });
    const desktopWithStack = nav2.style.getPropertyValue("--nav-room");
    isPhone = true;
    nav2.dispatch("transitionend");
    rafs.splice(0).forEach((fn) => fn());
    const phoneIgnoresStack = [nav2.style.getPropertyValue("--nav-room"), nav2.dataset.backW ?? "", nav2.classList.contains("tight")];
    // Remove back -> tight cleared even when previously set
    nav2.children = [nav2Title];
    nav2.classList.add("tight");
    nav2.dispatch("transitionend");
    rafs.splice(0).forEach((fn) => fn());
    const noBackUntight = nav2.classList.contains("tight");

    // mountBars: (a) signed-in with pastedTokens enabled, (b) signed-out fallback pathname without .erga-crumbs, (c) no .erga-agent-share
    const docIn = new FakeDocument();
    docIn.body!.append(
      mk("div", { className: "erga-view-buttons" }, [mk("button", { className: "erga-agent-share" })]),
      mk("div", { className: "erga-account", data: { ergaAccount: "in" } })
    );
    stubs.set("document", docIn);
    mountBars(docIn as unknown as Document, docIn.body as unknown as HTMLElement);
    const hIn = docIn.body!.querySelector("erga-connect")!;

    const doc2 = new FakeDocument();
    const b2 = mk("div", { className: "erga-view-buttons" }, [mk("button", { className: "erga-agent-share" })]);
    const accOut = mk("div", { className: "erga-account", data: { ergaAccount: "out" } });
    doc2.body!.append(b2, accOut);
    stubs.set("document", doc2);
    mountBars(doc2 as unknown as Document, doc2.body as unknown as HTMLElement);
    const h2 = doc2.body!.querySelector("erga-connect")!;
    h2.shadowRoot!.querySelector('[data-way="mcp"] .head')!.dispatch("click");

    const docNoShare = new FakeDocument();
    docNoShare.body!.append(mk("div", { className: "erga-view-buttons" }));
    stubs.set("document", docNoShare);
    mountBars(docNoShare as unknown as Document, docNoShare.body as unknown as HTMLElement);

    checkEq(
      bad,
      "mountQuick-stack-and-mountBars-fallbacks",
      [
        desktopWithStack,
        phoneIgnoresStack,
        noBackUntight,
        observedResizes.includes(stack),
        barEdge(bar2 as unknown as HTMLElement, mk("div") as unknown as HTMLElement),
        hIn.shadowRoot!.querySelector('[data-way="token"] .head')!.getAttribute("aria-disabled"),
        h2.shadowRoot!.querySelector('[data-way="token"] .head')!.getAttribute("aria-disabled"),
        h2.shadowRoot!.querySelector('[data-way="mcp"] pre')!.textContent.includes("/alice/doc"),
        docNoShare.body!.querySelector("erga-connect"),
      ],
      ["230px", ["292px", "", false], false, true, 300, null, "true", true, null]
    );
  } finally {
    stubs.restore();
  }
  return bad;
}

defineOracle<BarEdgeCase, BarEdgeCase, { edge: number; domFailures: string[] }>({
  id: "client.common.bars-and-quick",
  owns: ["client/common/quick.ts", "client/common/bars.ts"],
  law: {
    id: "client.common.bars-and-quick.law",
    statement:
      "barEdge matches its exact save-mark and stack-width geometry; mountQuick computes --nav-room, toggles .tight on phones, coalesces observer triggers via rAF, and yields when editor is ready; mountBars wires mountQuick and mountConnectDialog from page metadata.",
    authority: "client/common/quick.ts",
  },
  arbitrary: Arbitrary.schema(BarEdgeSchema),
  histories: {
    fixed: [{ name: "mark-and-stack-edge", history: { barLeft: 320, markWidth: 24, stackWidth: 48 } }],
    fixedSeeds: [795, 796],
    runs: 15,
  },
  model: (c) => ({ edge: toyBarEdge(c), domFailures: [] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (c, obs) => {
        const domFailures = c.barLeft == 320 && c.markWidth == 24 && c.stackWidth == 48 ? await runBarsAndQuickDomCheck() : [];
        obs("out", { edge: realBarEdge(c), domFailures });
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: async (c, obs) => obs("out", { edge: toyBarEdge(c), domFailures: [] }),
    },
  ],
  check: (_h, trace, expected) => {
    const out = trace.find((o: Observation) => o.checkpoint == "out")?.value as { edge: number; domFailures: string[] } | undefined;
    if (!out) return violation("client.common.bars-and-quick.law", "out", "missing out");
    if (out.domFailures.length)
      return violation("client.common.bars-and-quick.law", "out", out.domFailures.join("; "), { actual: out.domFailures, expected: [] });
    return differs("client.common.bars-and-quick.law", "out", out.edge, expected.edge, "barEdge diverged") ?? pass;
  },
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  calibrations: [
    {
      name: "catches-barEdge-dropping-save-mark-width",
      law: "client.common.bars-and-quick.law",
      difference: /diverged/,
      history: "mark-and-stack-edge",
      corrupt: (t) => t.map((o) => (o.checkpoint == "out" ? { ...o, value: { ...(o.value as object), edge: 260 } } : o)),
    },
  ],
  determinism: true,
});
