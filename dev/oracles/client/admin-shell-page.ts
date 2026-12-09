// Oracle for client/admin/admin.ts (admin single-page navigation shell, view lifecycle, section mounting, scroll/history).
// Uses a persistent harness mounted once across calls so direct static/dynamic import of `client/admin/admin.ts` is
// instrumented by `gaps.ts` AND repeatable for determinism & every mutant run.
// Imported by dev/oracles/client/client-admin.oracle.test.ts.

import { defineOracle, type Observation, pass, violation } from "../index.ts";
import { BASE_NOW, checkEq, El, el, flush, makeClock, makeSaveStateEl, makeStubGlobals, parseHtml } from "./admin-dom-harness.ts";

function makePageHtml(opts: {
  title: string;
  section: string;
  sheet?: string;
  build?: string;
  crumb?: string;
  currentHref?: string;
  me?: string;
  bodyHtml?: string;
  withMain?: boolean;
}): string {
  const sheet = opts.sheet === "" ? "" : `<link id="erga-admin-style" href="${opts.sheet ?? "/static/admin-v1.css"}">`;
  const build = opts.build === "" ? "" : `<meta name="erga-build" content="${opts.build ?? "b1"}">`;
  const curHref = opts.currentHref ?? `/admin/${opts.section}`;
  const mainHtml =
    opts.withMain === false
      ? ""
      : `<main id="admin-panes" class="panes-${opts.section}" data-section="${opts.section}" data-me="${opts.me ?? "ada"}">${opts.bodyHtml ?? ""}</main>`;
  return (
    `<html><head><title>${opts.title}</title>${sheet}${build}</head><body>` +
    `<div class="erga-crumbs"><span class="erga-here">${opts.crumb ?? opts.title}</span></div>` +
    `<nav class="admin-side"><a href="/admin/changes"${curHref == "/admin/changes" ? ' aria-current="page"' : ""}>Changes</a>` +
    `<a href="/admin/documents"${curHref == "/admin/documents" ? ' aria-current="page"' : ""}>Docs</a>` +
    `<a href="/admin/deploy"${curHref == "/admin/deploy" ? ' aria-current="page"' : ""}>Deploy</a></nav>` +
    `${mainHtml}</body></html>`
  );
}

function makeDocFromHtml(html: string) {
  const root = new El("document");
  root.append(...parseHtml(html));
  const titleEl = root.querySelector("title");
  return {
    title: titleEl?.textContent ?? "",
    getElementById: (id: string) => root.querySelector(`#${id}`),
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
  };
}

interface ShellHarness {
  rootEl: El;
  head: El;
  body: El;
  docEl: El;
  winEl: El;
  buildMeta: El;
  crumbHere: El;
  sideChanges: El;
  sideDocs: El;
  sideDeploy: El;
  shareBtn: El;
  main: El;
  win: Record<string, unknown>;
  doc: Record<string, unknown>;
  loc: {
    origin: string;
    protocol: string;
    host: string;
    pathname: string;
    search: string;
    href: string;
    assignCalls: string[];
    reloadCalls: number;
    assign(u: string): void;
    reload(): void;
  };
  setLoc(u: string): void;
  hist: {
    scrollRestoration: string;
    state: Record<string, unknown> | null;
    pushes: string[];
    replaces: { state: unknown; url: string }[];
    pushState(s: Record<string, unknown> | null, t: string, url: string): void;
    replaceState(s: Record<string, unknown> | null, t: string, url: string): void;
  };
  pages: Map<string, () => Promise<Response>>;
  getScrollY(): number;
  setScrollY(y: number): void;
  scrollTos: [number, number][];
  getViewEvents(): number;
  resetCounters(): void;
  booted: boolean;
}

let shared: ShellHarness | null = null;

function getShellHarness(): ShellHarness {
  if (shared) return shared;
  const rootEl = new El("html");
  const head = new El("head");
  const body = new El("body");
  rootEl.append(head, body);
  const docEl = new El("document");
  docEl.append(rootEl);
  const winEl = new El("window");

  const styleLink = el("link", { id: "erga-admin-style", attrs: { href: "/static/admin-v1.css" } });
  const buildMeta = el("meta", { attrs: { name: "erga-build", content: "b1" } });
  head.append(styleLink, buildMeta);

  const crumbHere = el("span", { className: "erga-here", text: "Changes" });
  const sideToggle = el("button", { id: "side-toggle", type: "button" });
  const sideChanges = el("a", { attrs: { href: "/admin/changes", "aria-current": "page" }, text: "Changes" });
  const sideDocs = el("a", { attrs: { href: "/admin/documents" }, text: "Docs" });
  const sideDeploy = el("a", { attrs: { href: "/admin/deploy" }, text: "Deploy" });
  const side = el("nav", { className: "admin-side" }, [sideToggle, sideChanges, sideDocs, sideDeploy]);
  const shareBtn = el("button", { id: "btn-share", type: "button" });
  const account = el("div", {
    className: "erga-account",
    data: { ergaPastedTokens: "1", ergaBridgeInstall: "https://dl.example.com/install.sh" },
  });
  const saveEl = makeSaveStateEl();
  const main = el("main", { id: "admin-panes", className: "panes-changes", data: { section: "changes", me: "ada" } }, [
    el("time", { dateTime: new Date(BASE_NOW - 120_000).toISOString(), text: "raw-init" }),
  ]);
  body.append(el("div", { className: "erga-crumbs" }, [crumbHere]), side, shareBtn, account, saveEl, main);

  const loc = {
    origin: "https://erga.example.com",
    protocol: "https:",
    host: "erga.example.com",
    pathname: "/admin/changes",
    search: "",
    href: "https://erga.example.com/admin/changes",
    assignCalls: [] as string[],
    reloadCalls: 0,
    assign(u: string) {
      this.assignCalls.push(u);
    },
    reload() {
      this.reloadCalls++;
    },
  };
  const setLoc = (u: string) => {
    const parsed = new URL(u, loc.origin);
    loc.pathname = parsed.pathname;
    loc.search = parsed.search;
    loc.href = parsed.href;
  };
  const hist = {
    scrollRestoration: "auto",
    state: null as Record<string, unknown> | null,
    pushes: [] as string[],
    replaces: [] as { state: unknown; url: string }[],
    pushState(s: Record<string, unknown> | null, _t: string, url: string) {
      this.state = s;
      this.pushes.push(url);
      if (url) setLoc(url);
    },
    replaceState(s: Record<string, unknown> | null, _t: string, url: string) {
      this.state = s;
      this.replaces.push({ state: s, url });
      if (url) setLoc(url);
    },
  };

  let curScrollY = 0;
  const scrollTos: [number, number][] = [];
  let viewEvents = 0;
  const win: Record<string, unknown> = {
    ergaLive: { connection() {}, signedOut() {} },
    setTimeout: (...a: Parameters<typeof setTimeout>) => globalThis.setTimeout(...a),
    clearTimeout: (...a: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...a),
    addEventListener: (t: string, fn: (e: unknown) => void, o?: unknown) => winEl.addEventListener(t, fn as never, o as never),
    removeEventListener: (t: string, fn: (e: unknown) => void) => winEl.removeEventListener(t, fn as never),
    dispatchEvent: (ev: { type: string }) => {
      if (ev.type == "erga:admin-view") viewEvents++;
      return winEl.dispatchEvent(ev as never);
    },
  };
  const doc: Record<string, unknown> = {
    documentElement: rootEl,
    head,
    body,
    title: "Changes",
    defaultView: win,
    hidden: false,
    activeElement: null as El | null,
    contains: (node: El | null) => docEl.contains(node),
    getElementById: (id: string) => docEl.descendants().find((d) => d.id == id) ?? null,
    querySelector: (sel: string) => docEl.querySelector(sel),
    querySelectorAll: (sel: string) => docEl.querySelectorAll(sel),
    createElement: (tag: string) => {
      const n = new El(tag) as El & { attachShadow?: (o: { mode: string }) => El; style?: Record<string, unknown> };
      n.style = { setProperty() {} };
      n.attachShadow = () => new El("shadow");
      return n;
    },
    importNode: (node: El, deep?: boolean) => node.cloneNode(deep),
    addEventListener: (t: string, fn: (e: unknown) => void, o?: unknown) => docEl.addEventListener(t, fn as never, o as never),
    removeEventListener: (t: string, fn: (e: unknown) => void) => docEl.removeEventListener(t, fn as never),
  };

  shared = {
    rootEl,
    head,
    body,
    docEl,
    winEl,
    buildMeta,
    crumbHere,
    sideChanges,
    sideDocs,
    sideDeploy,
    shareBtn,
    main,
    win,
    doc,
    loc,
    setLoc,
    hist,
    pages: new Map(),
    getScrollY: () => curScrollY,
    setScrollY: (y: number) => {
      curScrollY = y;
    },
    scrollTos,
    getViewEvents: () => viewEvents,
    resetCounters() {
      loc.assignCalls.length = 0;
      loc.reloadCalls = 0;
      hist.pushes.length = 0;
      hist.replaces.length = 0;
      hist.state = null;
      scrollTos.length = 0;
      curScrollY = 0;
      viewEvents = 0;
      crumbHere.focused = false;
      crumbHere.tabIndex = 0;
      doc.activeElement = null;
      rootEl.classList.remove("admin-loading");
    },
    booted: false,
  };
  return shared;
}

async function runAdminShellCheck(): Promise<string[]> {
  const bad: string[] = [];
  const h = getShellHarness();
  const clock = makeClock();
  const consoleErrs: unknown[] = [];
  const lsStore = new Map<string, string>();
  const ssStore = new Map<string, string>();

  const stubs = makeStubGlobals([
    "window",
    "document",
    "Document",
    "HTMLElement",
    "location",
    "history",
    "scrollY",
    "scrollTo",
    "addEventListener",
    "DOMParser",
    "fetch",
    "WebSocket",
    "CSS",
    "navigator",
    "localStorage",
    "sessionStorage",
    "matchMedia",
    "requestAnimationFrame",
    "Event",
  ]);
  stubs.set("window", h.win);
  stubs.set("document", h.doc);
  stubs.set("Document", Object);
  stubs.set("HTMLElement", El);
  stubs.set("location", h.loc);
  stubs.set("history", h.hist);
  Object.defineProperty(globalThis, "scrollY", { get: () => h.getScrollY(), configurable: true });
  stubs.set("scrollTo", (x: number, y: number) => {
    h.setScrollY(y);
    h.scrollTos.push([x, y]);
  });
  stubs.set("addEventListener", (t: string, fn: (e: unknown) => void, o?: unknown) => h.winEl.addEventListener(t, fn as never, o as never));
  stubs.set(
    "DOMParser",
    class {
      parseFromString(html: string) {
        return makeDocFromHtml(html);
      }
    }
  );
  stubs.set(
    "Event",
    class {
      type: string;
      constructor(type: string) {
        this.type = type;
      }
    }
  );
  stubs.set("CSS", { escape: (s: string) => s });
  stubs.set("navigator", { onLine: true, clipboard: { writeText: async () => {} } });
  stubs.set("localStorage", {
    getItem: (k: string) => lsStore.get(k) ?? null,
    setItem: (k: string, v: string) => void lsStore.set(k, v),
    removeItem: (k: string) => void lsStore.delete(k),
  });
  stubs.set("sessionStorage", {
    getItem: (k: string) => ssStore.get(k) ?? null,
    setItem: (k: string, v: string) => void ssStore.set(k, v),
    removeItem: (k: string) => void ssStore.delete(k),
  });
  stubs.set("matchMedia", () => ({ matches: false, addEventListener() {} }));
  stubs.set("requestAnimationFrame", (fn: () => void) => (fn(), 1));
  stubs.set(
    "WebSocket",
    class {
      static OPEN = 1;
      readyState = 1;
      send() {}
      close() {}
    }
  );
  const fetchReqs: { url: string; accept: string; credentials: string }[] = [];
  stubs.set("fetch", async (url: string, init?: RequestInit) => {
    const u = new URL(String(url), h.loc.origin);
    const accept = String(((init?.headers ?? {}) as Record<string, string>).Accept ?? "");
    fetchReqs.push({ url: u.pathname, accept, credentials: String(init?.credentials ?? "") });
    const handler = h.pages.get(u.pathname + u.search) ?? h.pages.get(u.pathname);
    if (handler) {
      if (init?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      return handler();
    }
    return new Response(JSON.stringify({ ok: true, rows: {} }), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  const origErr = console.error;
  console.error = (...args: unknown[]) => consoleErrs.push(args);

  try {
    h.pages.clear();
    h.pages.set("/admin/changes", async () => {
      const html = makePageHtml({
        title: "Changes",
        section: "changes",
        build: "b1",
        crumb: "Changes",
        bodyHtml: `<time datetime="${new Date(BASE_NOW - 120_000).toISOString()}">raw-init</time>`,
      });
      return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
    });

    if (!h.booted) {
      await import("../../../client/admin/admin.ts");
      h.booted = true;
    } else {
      const admin = h.win.ergaAdmin as { go(url: string, opts?: { replace?: boolean }): Promise<void> };
      await admin.go("/admin/changes", { replace: true });
    }
    h.resetCounters();
    // Clean any temporary test links from previous runs
    for (const old of h.body.querySelectorAll(".test-link")) old.remove();

    const admin = h.win.ergaAdmin as { go(url: string, opts?: { replace?: boolean }): Promise<void>; reload(): Promise<void> };
    const initView = h.win.ergaView as { signal: AbortSignal; onLeave(fn: () => void): void; leave(): void };
    let leaveRan = 0;
    let afterThrowRan = 0;
    initView.onLeave(() => {
      leaveRan++;
      throw new Error("leave boom");
    });
    initView.onLeave(() => afterThrowRan++);

    checkEq(
      bad,
      "initial-boot",
      [
        h.hist.scrollRestoration,
        typeof admin?.go,
        typeof admin?.reload,
        h.main.querySelector("time")!.textContent.includes("ago"),
        h.shareBtn.getAttribute("aria-haspopup"),
      ],
      ["manual", "function", "function", true, "dialog"]
    );

    // 2) Navigate to /admin/documents#sec%201 while focus is inside <main> -> swaps title/build/crumb/aria-current/main,
    //    runs old onLeave (resilient to throw), moves focus to crumb, decodes hash & scrolls into view, dispatches erga:admin-view!
    h.pages.set("/admin/documents", async () => {
      const html = makePageHtml({
        title: "Documents",
        section: "documents",
        build: "b2",
        crumb: "Documents",
        me: "bob",
        bodyHtml: '<div id="sec+1">anchor</div><ol class="settings"></ol>',
      });
      return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
    });
    const innerBtn = el("button");
    h.main.append(innerBtn);
    h.doc.activeElement = innerBtn;
    h.setScrollY(120);
    await admin.go("/admin/documents#sec%2B1");
    let immediateAfterAbort = 0;
    initView.onLeave(() => immediateAfterAbort++);
    const docReq = fetchReqs.find((r) => r.url == "/admin/documents");
    h.crumbHere.focused = false;
    h.doc.activeElement = h.sideDocs;
    const pushesBeforeSame = h.hist.pushes.length;
    await admin.go("/admin/documents#sec%2B1");
    const sameHrefReplaced = h.hist.pushes.length == pushesBeforeSame && !h.crumbHere.focused;

    checkEq(
      bad,
      "go-swap-focus-hash-and-view-leave",
      [
        leaveRan,
        afterThrowRan,
        immediateAfterAbort,
        consoleErrs.length,
        initView.signal.aborted,
        [docReq?.accept, docReq?.credentials],
        h.doc.title,
        h.buildMeta.getAttribute("content"),
        h.crumbHere.textContent,
        h.crumbHere.tabIndex,
        h.sideChanges.getAttribute("aria-current"),
        h.sideDocs.getAttribute("aria-current"),
        [h.main.className, h.main.dataset.section, h.main.dataset.me],
        h.main.children.find((c) => c.id == "sec+1")!.scrolledIntoView,
        sameHrefReplaced,
        h.getViewEvents(),
        h.hist.pushes.at(-1),
        h.rootEl.classList.contains("admin-loading"),
      ],
      [
        1,
        1,
        1,
        1,
        true,
        ["text/html", "same-origin"],
        "Documents",
        "b2",
        "Documents",
        -1,
        null,
        "page",
        ["panes-documents", "documents", "bob"],
        1,
        true,
        2,
        "https://erga.example.com/admin/documents#sec%2B1",
        false,
      ]
    );

    // 3) Click interception: admin link navigates; modified/non-left/defaultPrevented/target=_blank/download/data-reload/non-admin/same-page-hash ignored!
    h.pages.set("/admin/deploy", async () => {
      const html = makePageHtml({
        title: "Deploy",
        section: "deploy",
        bodyHtml: `<div id="deploy-live"></div><time datetime="${new Date(BASE_NOW - 120_000).toISOString()}">untouched</time>`,
      });
      return new Response(html, { status: 200, headers: { "Content-Type": "text/html" } });
    });
    const linkDeploy = el("a", { className: "test-link", attrs: { href: "/admin/deploy" } });
    const linkBlank = el("a", { className: "test-link", attrs: { href: "/admin/deploy", target: "_blank" } });
    const linkSelf = el("a", { className: "test-link", attrs: { href: "/admin/documents", target: "_self" } });
    const linkDl = el("a", { className: "test-link", attrs: { href: "/admin/deploy", download: "" } });
    const linkReload = el("a", { className: "test-link", attrs: { href: "/admin/deploy" }, data: { reload: "" } });
    const linkOut = el("a", { className: "test-link", attrs: { href: "/settings" } });
    const linkCross = el("a", { className: "test-link", attrs: { href: "https://other.example.com/admin/deploy" } });
    const linkHash = el("a", { className: "test-link", attrs: { href: "/admin/documents#sec1" } });
    h.body.append(linkDeploy, linkBlank, linkSelf, linkDl, linkReload, linkOut, linkCross, linkHash);

    const evPrevented = h.docEl.dispatch("click", { target: linkDeploy, button: 0, defaultPrevented: true });
    const evNonLink = h.docEl.dispatch("click", { target: h.body, button: 0 });
    const evIgnored = [
      h.docEl.dispatch("click", { target: linkDeploy, button: 1 }),
      h.docEl.dispatch("click", { target: linkDeploy, button: 0, metaKey: true }),
      h.docEl.dispatch("click", { target: linkDeploy, button: 0, ctrlKey: true }),
      h.docEl.dispatch("click", { target: linkDeploy, button: 0, shiftKey: true }),
      h.docEl.dispatch("click", { target: linkDeploy, button: 0, altKey: true }),
      h.docEl.dispatch("click", { target: linkBlank, button: 0 }),
      h.docEl.dispatch("click", { target: linkDl, button: 0 }),
      h.docEl.dispatch("click", { target: linkReload, button: 0 }),
      h.docEl.dispatch("click", { target: linkOut, button: 0 }),
      h.docEl.dispatch("click", { target: linkCross, button: 0 }),
      h.docEl.dispatch("click", { target: linkHash, button: 0 }),
      evNonLink,
    ].map((e) => e.defaultPrevented);
    const eventsAfterPrevented = h.getViewEvents();

    const evNav = h.docEl.dispatch("click", { target: linkDeploy, button: 0 });
    await flush();
    const deployTimeUntouched = h.main.querySelector("time")?.textContent;
    const evSelf = h.docEl.dispatch("click", { target: linkSelf, button: 0 });
    await flush();
    checkEq(
      bad,
      "click-interception-and-deploy-skips-times",
      [
        evIgnored,
        evPrevented.defaultPrevented,
        eventsAfterPrevented,
        evNav.defaultPrevented,
        deployTimeUntouched,
        evSelf.defaultPrevented,
        h.main.dataset.section,
      ],
      [[false, false, false, false, false, false, false, false, false, false, false, false], true, 2, true, "untouched", true, "documents"]
    );

    // 4) Scroll debounce (300ms), pagehide keepScroll, reload() keeps scrollY, and popstate restores ergaScroll (and ignores same-path hash popstate!)
    h.setScrollY(240);
    h.winEl.dispatch("scroll");
    h.winEl.dispatch("scroll");
    await clock.advance(300);
    const savedScroll = (h.hist.state as { ergaScroll?: number } | null)?.ergaScroll;
    h.setScrollY(310);
    h.winEl.dispatch("pagehide");
    const savedOnPagehide = (h.hist.state as { ergaScroll?: number } | null)?.ergaScroll;
    await admin.reload();
    const scrollAfterReload = h.getScrollY();

    const eventsBeforeSamePop = h.getViewEvents();
    h.winEl.dispatch("popstate", { state: { ergaScroll: 55 } } as never);
    await flush();
    const eventsAfterSamePop = h.getViewEvents();
    h.setLoc("/admin/deploy");
    h.winEl.dispatch("popstate", { state: { ergaScroll: 77 } } as never);
    await flush();
    checkEq(
      bad,
      "scroll-reload-and-popstate",
      [savedScroll, savedOnPagehide, scrollAfterReload, eventsAfterSamePop == eventsBeforeSamePop, h.main.dataset.section, h.getScrollY()],
      [240, 310, 310, true, "deploy", 77]
    );

    // 5) Mount ALL remaining sections (analytics, auth, access, agents, feedback, /admin root) & replace & popstate redirect & abort!
    h.pages.set(
      "/admin",
      async () =>
        new Response(makePageHtml({ title: "Admin", section: "analytics" }), { status: 200, headers: { "Content-Type": "text/html" } })
    );
    h.pages.set(
      "/admin/feedback",
      async () =>
        new Response(makePageHtml({ title: "Feedback", section: "feedback" }), { status: 200, headers: { "Content-Type": "text/html" } })
    );
    h.pages.set(
      "/admin/auth",
      async () => new Response(makePageHtml({ title: "Auth", section: "auth" }), { status: 200, headers: { "Content-Type": "text/html" } })
    );
    h.pages.set(
      "/admin/access",
      async () =>
        new Response(
          makePageHtml({
            title: "Access",
            section: "access",
            bodyHtml:
              '<select id="rule-kind"></select><form id="rule-add"><input name="value"></form><ol data-live-kind="rule"></ol><ol data-live-kind="user"></ol>',
          }),
          { status: 200, headers: { "Content-Type": "text/html" } }
        )
    );
    h.pages.set(
      "/admin/agents",
      async () =>
        new Response(
          makePageHtml({
            title: "Agents",
            section: "agents",
            bodyHtml:
              '<select id="agent-keys"><option value="server">s</option></select><p id="keys-mode-hint"></p><ol data-live-kind="apikey"></ol><ol class="server-only"></ol><ol class="llm-models-list"></ol>',
          }),
          { status: 200, headers: { "Content-Type": "text/html" } }
        )
    );
    h.pages.set("/admin/redir-in", async () => {
      const r = new Response(makePageHtml({ title: "Docs", section: "documents" }), {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
      Object.defineProperty(r, "url", { value: "https://erga.example.com/admin/documents" });
      return r;
    });
    let releaseSlowNav!: () => void;
    const slowNav = new Promise<void>((r) => (releaseSlowNav = r));
    h.pages.set("/admin/slow", async () => {
      await slowNav;
      return new Response(makePageHtml({ title: "Slow", section: "changes" }), { status: 200, headers: { "Content-Type": "text/html" } });
    });
    const slowP = admin.go("/admin/slow");
    await admin.go("/admin", { replace: true });
    releaseSlowNav();
    await slowP;
    const sectionAfterAbort = h.main.dataset.section;
    const visitedSections: string[] = [];
    for (const p of ["/admin/auth", "/admin/access", "/admin/agents", "/admin/feedback"]) {
      await admin.go(p);
      visitedSections.push(h.main.dataset.section ?? "");
    }
    h.setLoc("/admin/redir-in");
    h.winEl.dispatch("popstate", { state: { ergaScroll: 0 } } as never);
    await flush();
    const popstateRedirectUrl = h.hist.replaces.at(-1)?.url;

    // 6) Whole-page fallbacks: !r.ok, non-admin redirect, non-HTML, missing #admin-panes, stylesheet mismatch, network error, push:false reload!
    const beforeAssign = h.loc.assignCalls.length;
    h.pages.set("/admin/err500", async () => new Response("err", { status: 500, headers: { "Content-Type": "text/html" } }));
    h.pages.set("/admin/json", async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
    h.pages.set(
      "/admin/nomain",
      async () =>
        new Response(makePageHtml({ title: "X", section: "changes", withMain: false }), {
          status: 200,
          headers: { "Content-Type": "text/html" },
        })
    );
    h.pages.set(
      "/admin/newsheet",
      async () =>
        new Response(makePageHtml({ title: "X", section: "changes", sheet: "/static/admin-v2.css" }), {
          status: 200,
          headers: { "Content-Type": "text/html" },
        })
    );
    h.pages.set("/admin/redirect-out", async () => {
      const r = new Response("<html></html>", { status: 200, headers: { "Content-Type": "text/html" } });
      Object.defineProperty(r, "url", { value: "https://erga.example.com/auth/login" });
      return r;
    });
    h.pages.set("/admin/throw", async () => {
      throw new Error("net down");
    });

    for (const p of ["/admin/err500", "/admin/json", "/admin/nomain", "/admin/newsheet", "/admin/redirect-out", "/admin/throw"]) {
      await admin.go(p);
    }
    const assignDelta = h.loc.assignCalls.length - beforeAssign;
    h.setLoc("/admin/err500");
    h.winEl.dispatch("popstate", { state: null } as never);
    await flush();

    checkEq(
      bad,
      "sections-abort-and-whole-fallbacks",
      [
        sectionAfterAbort,
        visitedSections,
        popstateRedirectUrl,
        assignDelta,
        h.loc.reloadCalls,
        h.rootEl.classList.contains("admin-loading"),
      ],
      ["analytics", ["auth", "access", "agents", "feedback"], "https://erga.example.com/admin/documents", 6, 1, false]
    );
  } finally {
    console.error = origErr;
    (h.win.ergaView as { leave?: () => void } | undefined)?.leave?.();
    stubs.restore();
    clock.restore();
  }
  return bad;
}

defineOracle<{ run: true }, { run: true }, null>({
  id: "client.admin.shell",
  owns: ["client/admin/admin.ts"],
  law: {
    id: "client.admin.shell.law",
    statement:
      "The admin shell initializes scrollRestoration, Connect an agent, ergaView, and mountSection; intercepts plain admin link clicks; swaps title/build/crumb/nav/main and transfers focus on navigation; aborts superseded loads; restores scroll on popstate/reload; and falls back to whole-page loads on redirects, errors, missing layout, or build stylesheet mismatch.",
    authority: "client/admin/admin.ts",
  },
  histories: { fixed: [{ name: "admin-shell-navigation-and-fallbacks", history: { run: true } }] },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (_h, obs) => obs("failures", await runAdminShellCheck()) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.admin.shell.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-stylesheet-mismatch-swapping-instead-of-whole-load",
      law: "client.admin.shell.law",
      difference: /sections-abort-and-whole-fallbacks/,
      history: "admin-shell-navigation-and-fallbacks",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["sections-abort-and-whole-fallbacks: assignDelta 5"] } : o)),
    },
  ],
  determinism: true,
});
