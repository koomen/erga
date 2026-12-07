// Erga Oracles for Page-Runtime Reader Pure Logic:
//   - page-runtime/reader/cookie-guard.ts (real-only)
//   - page-runtime/reader/viewer-patch.ts (real-only)

import { Arbitrary, Schema } from "effect";
import { stripBootstrapPass, watchCookieBlocked } from "../../../page-runtime/reader/cookie-guard.ts";
import { patchDocumentHtml } from "../../../page-runtime/reader/viewer-patch.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";
import { makeMiniDoc, MiniEl, MiniText } from "./mini-dom.ts";

const obsOf = (trace: readonly Observation[], cp: string) => trace.find((o) => o.checkpoint === cp)?.value;

// ===========================================================================
// ORACLE 1: Cookie guard (`page-runtime/reader/cookie-guard.ts`)
// ===========================================================================

const CookieHistorySchema = Schema.Struct({
  search: Schema.Literals([
    "",
    "?foo=1",
    "?erga-pass=tok",
    "?foo=1&erga-pass=tok&bar=2",
    "?erga-pass=tok&erga-offline=1",
    "?erga-offline=1",
    "?my-erga-pass=1",
  ]),
  checkStatus: Schema.Literals([204, 401]),
  probeStatus: Schema.Literals([403, 404, 200]),
  sameOrigin: Schema.Boolean,
  underPrefix: Schema.Boolean,
  dark: Schema.Boolean,
  errorCount: Schema.Literals([1, 3]),
  swFailed: Schema.Boolean,
});
type CookieHistory = typeof CookieHistorySchema.Type;

defineOracle<CookieHistory, CookieHistory, null>({
  id: "page-runtime.reader.cookie-guard",
  owns: ["page-runtime/reader/cookie-guard.ts"],
  law: {
    id: "page-runtime.reader.cookie-guard.law",
    statement:
      "stripBootstrapPass strips erga-pass/erga-offline cleanly and returns true iff erga-pass without erga-offline; watchCookieBlocked probes /erga-cookie-check and matching same-origin prefix resource errors at most once on online bootstrap, notifies parent erga-no-cookie once on 401/403, relays erga-need-pass from SW, and renders an accessible recovery card only on parent erga-sw-failed.",
    authority: "page-runtime/reader/cookie-guard.ts",
  },
  arbitrary: Arbitrary.schema(CookieHistorySchema),
  histories: {
    fixedSeeds: [101],
    runs: 30,
    fixed: [
      {
        name: "blocked-403-probes-once-and-shows-card-light",
        enters: ["boot-online", "probed-403"],
        history: {
          search: "?foo=1&erga-pass=tok&bar=2",
          checkStatus: 204,
          probeStatus: 403,
          sameOrigin: true,
          underPrefix: true,
          dark: false,
          errorCount: 3,
          swFailed: true,
        },
      },
      {
        name: "early-401-notifies-parent-and-dark-card",
        enters: ["boot-online", "check-401"],
        history: {
          search: "?erga-pass=tok",
          checkStatus: 401,
          probeStatus: 403,
          sameOrigin: true,
          underPrefix: true,
          dark: true,
          errorCount: 1,
          swFailed: true,
        },
      },
      {
        name: "blocked-403-dark-and-offline-404",
        enters: ["boot-offline", "probed-404"],
        history: {
          search: "?erga-pass=tok&erga-offline=1",
          checkStatus: 204,
          probeStatus: 404,
          sameOrigin: true,
          underPrefix: true,
          dark: true,
          errorCount: 1,
          swFailed: false,
        },
      },
    ],
  },
  states: ["boot-online", "boot-offline", "check-401", "probed-403", "probed-404"],
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, obs) {
        const g = globalThis as Record<string, unknown>;
        const origLoc = g.location,
          origHist = g.history,
          origHistCtor = g.History,
          origDoc = g.document,
          origEl = g.Element,
          origFetch = g.fetch,
          origMM = g.matchMedia,
          origParent = g.parent,
          origAdd = g.addEventListener,
          origNav = g.navigator,
          origSS = g.sessionStorage;
        const SHELL = "https://app.example.com";
        try {
          let replacedUrl: string | null = null;
          let reloaded = false;
          const posted: { msg: unknown; origin: string }[] = [];
          const winListeners = new Map<string, ((e: unknown) => void)[]>();
          const swListeners = new Map<string, ((e: unknown) => void)[]>();
          const ss = new Map<string, string>();
          g.sessionStorage = {
            getItem: (k: string) => ss.get(k) ?? null,
            setItem: (k: string, v: string) => ss.set(k, v),
            removeItem: (k: string) => ss.delete(k),
          };
          const fakeParent = {
            postMessage(msg: unknown, origin: string) {
              posted.push({ msg, origin });
            },
          };
          g.parent = fakeParent;
          g.addEventListener = (t: string, fn: (e: unknown) => void) => {
            winListeners.set(t, [...(winListeners.get(t) ?? []), fn]);
          };
          g.navigator = {
            serviceWorker: {
              addEventListener(t: string, fn: (e: unknown) => void) {
                swListeners.set(t, [...(swListeners.get(t) ?? []), fn]);
              },
            },
          };
          g.location = {
            href: `https://pages.example.com/d/1/index.html${plan.search}#h`,
            origin: "https://pages.example.com",
            pathname: "/d/1/index.html",
            search: plan.search,
            reload() {
              reloaded = true;
            },
          };
          g.History = {
            prototype: {
              replaceState(_s: unknown, _t: string, url: string) {
                replacedUrl = url;
              },
            },
          };
          g.history = { state: null };
          const boot = stripBootstrapPass();
          if (boot) obs("reach", "boot-online");
          else if (plan.search.includes("erga-offline")) obs("reach", "boot-offline");

          const doc = makeMiniDoc([], []);
          const docListeners = new Map<string, { fn: (e: unknown) => void; capture: boolean }[]>();
          let removedCapture: boolean | null = null;
          g.Element = MiniEl;
          g.matchMedia = (q: string) => ({ matches: q.includes("dark") && plan.dark });
          g.document = {
            ...doc,
            addEventListener(t: string, fn: (e: unknown) => void, capture?: boolean) {
              docListeners.set(t, [...(docListeners.get(t) ?? []), { fn, capture: !!capture }]);
            },
            removeEventListener(t: string, fn: (e: unknown) => void, capture?: boolean) {
              removedCapture = !!capture;
              docListeners.set(
                t,
                (docListeners.get(t) ?? []).filter((x) => x.fn !== fn)
              );
            },
          };
          let checkCalls = 0;
          let probes = 0;
          let fetchInit: Record<string, unknown> | null = null;
          g.fetch = async (url: string, init?: Record<string, unknown>) => {
            if (url.startsWith("/erga-cookie-check")) {
              checkCalls++;
              return new Response(null, { status: plan.checkStatus });
            }
            probes++;
            fetchInit = init ?? null;
            return new Response("", { status: plan.probeStatus });
          };
          watchCookieBlocked(() => "/d/1/", SHELL, boot);
          await Promise.resolve();
          await Promise.resolve();
          if (boot && plan.checkStatus === 401) obs("reach", "check-401");
          // Non-Element and attr-less elements must be ignored before probing
          for (const l of [...(docListeners.get("error") ?? [])]) {
            l.fn({ target: {} });
            l.fn({ target: new MiniEl("div") });
          }
          const href = plan.sameOrigin
            ? plan.underPrefix
              ? "/d/1/style.css"
              : "/other/style.css"
            : "https://cdn.example.net/d/1/style.css";
          const link = new MiniEl("link", { href });
          for (let i = 0; i < plan.errorCount; i++) {
            for (const l of [...(docListeners.get("error") ?? [])]) l.fn({ target: link });
          }
          await Promise.resolve();
          await Promise.resolve();
          // SW erga-need-pass relays to parent unconditionally.
          for (const fn of swListeners.get("message") ?? []) fn({ data: { type: "erga-need-pass" } });
          // Wrong origin erga-sw-failed must be ignored.
          for (const fn of winListeners.get("message") ?? [])
            fn({ source: fakeParent, origin: "https://evil.example", data: { type: "erga-sw-failed" } });
          if (plan.swFailed) {
            for (const fn of winListeners.get("message") ?? []) fn({ source: fakeParent, origin: SHELL, data: { type: "erga-sw-failed" } });
          }
          const card = doc.getElementById("erga-cookie-blocked");
          if (card) card.querySelector("button")?.dispatch("click");
          if (probes === 1 && plan.probeStatus === 403) obs("reach", "probed-403");
          if (!boot && plan.probeStatus === 404) obs("reach", "probed-404");
          obs("out", {
            boot,
            replacedUrl,
            checkCalls,
            probes,
            fetchInit,
            removedCapture,
            noCookieCount: posted.filter((p) => (p.msg as { type?: string })?.type === "erga-no-cookie" && p.origin === SHELL).length,
            needPassCount: posted.filter((p) => (p.msg as { type?: string })?.type === "erga-need-pass" && p.origin === SHELL).length,
            hasCard: card !== null,
            cardRole: card?.getAttribute("role") ?? null,
            cardErga: card?.hasAttribute("data-erga") ?? false,
            cardDarkBg: card ? card.style.cssText.includes("#111113") : false,
            reloaded,
          });
        } finally {
          g.location = origLoc;
          g.history = origHist;
          g.History = origHistCtor;
          g.document = origDoc;
          g.Element = origEl;
          g.fetch = origFetch;
          g.matchMedia = origMM;
          g.parent = origParent;
          g.addEventListener = origAdd;
          g.navigator = origNav;
          g.sessionStorage = origSS;
        }
      },
    },
  ],
  check: (plan, trace) => {
    const out = obsOf(trace, "out") as {
      boot: boolean;
      replacedUrl: string | null;
      checkCalls: number;
      probes: number;
      fetchInit: Record<string, unknown> | null;
      removedCapture: boolean | null;
      noCookieCount: number;
      needPassCount: number;
      hasCard: boolean;
      cardRole: string | null;
      cardErga: boolean;
      cardDarkBg: boolean;
      reloaded: boolean;
    };
    const u = new URL(`https://pages.example.com/d/1/index.html${plan.search}`);
    const wantBoot = u.searchParams.has("erga-pass") && !u.searchParams.has("erga-offline");
    if (out.boot !== wantBoot)
      return violation("page-runtime.reader.cookie-guard.law", "out", "boot flag mismatch", { actual: out.boot, expected: wantBoot });
    if (out.replacedUrl && (out.replacedUrl.includes("erga-pass") || out.replacedUrl.includes("erga-offline"))) {
      return violation("page-runtime.reader.cookie-guard.law", "out", "erga-pass/offline not stripped", {
        actual: out.replacedUrl,
        expected: "stripped",
      });
    }
    if (out.checkCalls !== (wantBoot ? 1 : 0))
      return violation("page-runtime.reader.cookie-guard.law", "out", "cookie-check count mismatch", {
        actual: out.checkCalls,
        expected: wantBoot ? 1 : 0,
      });
    const wantProbe = wantBoot && plan.checkStatus === 204 && plan.sameOrigin && plan.underPrefix ? 1 : 0;
    if (out.probes !== wantProbe)
      return violation("page-runtime.reader.cookie-guard.law", "out", "probe count mismatch", { actual: out.probes, expected: wantProbe });
    if (wantProbe === 1) {
      if (out.removedCapture !== true || out.fetchInit?.credentials !== "same-origin" || out.fetchInit?.cache !== "no-store") {
        return violation("page-runtime.reader.cookie-guard.law", "out", "probe listener removal or fetch opts wrong", {
          actual: out,
          expected: "capture=true, same-origin, no-store",
        });
      }
    }
    const wantNoCookie = wantBoot && (plan.checkStatus === 401 || (wantProbe === 1 && plan.probeStatus === 403)) ? 1 : 0;
    if (out.noCookieCount !== wantNoCookie)
      return violation("page-runtime.reader.cookie-guard.law", "out", "erga-no-cookie count mismatch", {
        actual: out.noCookieCount,
        expected: wantNoCookie,
      });
    if (out.needPassCount !== 1)
      return violation("page-runtime.reader.cookie-guard.law", "out", "erga-need-pass relay missing", {
        actual: out.needPassCount,
        expected: 1,
      });
    if (out.hasCard !== plan.swFailed)
      return violation("page-runtime.reader.cookie-guard.law", "out", "card visibility mismatch", {
        actual: out.hasCard,
        expected: plan.swFailed,
      });
    if (plan.swFailed && (out.cardRole !== "alert" || !out.cardErga || out.cardDarkBg !== plan.dark || !out.reloaded)) {
      return violation("page-runtime.reader.cookie-guard.law", "out", "recovery card attrs/theme/reload mismatch", {
        actual: out,
        expected: "alert, data-erga, theme match, reload",
      });
    }
    return pass;
  },
  determinism: true,
});

// ===========================================================================
// ORACLE 2: Viewer in-place DOM patch (`page-runtime/reader/viewer-patch.ts`)
// ===========================================================================

const PatchScenarioSchema = Schema.Struct({
  kind: Schema.Literals([
    "text-and-attr",
    "script-nomodule-diff",
    "script-content-diff",
    "base-diff",
    "opaque-canvas-attr-diff",
    "noedit-empty-preserved",
    "noedit-changed-reload",
    "stylesheet-attr-removed",
    "erga-nodes-preserved",
    "style-meta-svg-reorder",
  ]),
});
type PatchScenario = typeof PatchScenarioSchema.Type;

defineOracle<PatchScenario, PatchScenario, null>({
  id: "page-runtime.reader.viewer-patch",
  owns: ["page-runtime/reader/viewer-patch.ts"],
  law: {
    id: "page-runtime.reader.viewer-patch.law",
    statement:
      "patchDocumentHtml patches text/styles/meta/svg/reordered-ids in place preserving Erga nodes, runtime styles, and empty data-erga-noedit widgets, syncs removed stylesheet attributes, and returns false on any script/nomodule/base/opaque/static-noedit change.",
    authority: "page-runtime/reader/viewer-patch.ts",
  },
  arbitrary: Arbitrary.schema(PatchScenarioSchema),
  histories: {
    fixedSeeds: [202],
    runs: 25,
    fixed: [
      { name: "script-nomodule-must-reload", enters: ["reloaded"], history: { kind: "script-nomodule-diff" } },
      { name: "stylesheet-attr-removed", enters: ["patched"], history: { kind: "stylesheet-attr-removed" } },
      { name: "erga-nodes-preserved", enters: ["patched"], history: { kind: "erga-nodes-preserved" } },
      { name: "style-meta-svg-reorder", enters: ["patched"], history: { kind: "style-meta-svg-reorder" } },
    ],
  },
  states: ["patched", "reloaded"],
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, obs) {
        const g = globalThis as Record<string, unknown>;
        const origParser = g.DOMParser;
        try {
          let liveDoc = makeMiniDoc([], [new MiniEl("p", { id: "p1", style: "color:red", "data-old": "1" }, [new MiniText("old")])], "Old");
          let nextDoc = makeMiniDoc([], [new MiniEl("p", { id: "p1", class: "hi" }, [new MiniText("new")])], "New");

          if (plan.kind === "script-nomodule-diff") {
            liveDoc = makeMiniDoc([new MiniEl("script", { src: "/a.js" })], [new MiniEl("p", {}, [new MiniText("x")])]);
            nextDoc = makeMiniDoc([new MiniEl("script", { src: "/a.js", nomodule: "" })], [new MiniEl("p", {}, [new MiniText("x")])]);
          } else if (plan.kind === "script-content-diff") {
            liveDoc = makeMiniDoc([new MiniEl("script", {}, [new MiniText("a=1")])], []);
            nextDoc = makeMiniDoc([new MiniEl("script", {}, [new MiniText("a=2")])], []);
          } else if (plan.kind === "base-diff") {
            liveDoc = makeMiniDoc([new MiniEl("base", { href: "/a/" })], []);
            nextDoc = makeMiniDoc([new MiniEl("base", { href: "/b/" })], []);
          } else if (plan.kind === "opaque-canvas-attr-diff") {
            liveDoc = makeMiniDoc([], [new MiniEl("canvas", { width: "100" })]);
            nextDoc = makeMiniDoc([], [new MiniEl("canvas", { width: "200" })]);
          } else if (plan.kind === "noedit-empty-preserved") {
            liveDoc = makeMiniDoc(
              [],
              [new MiniEl("div", { "data-erga-noedit": "", id: "w" }, [new MiniEl("span", {}, [new MiniText("runtime")])])]
            );
            nextDoc = makeMiniDoc([], [new MiniEl("div", { "data-erga-noedit": "", id: "w" })]);
          } else if (plan.kind === "noedit-changed-reload") {
            liveDoc = makeMiniDoc([], [new MiniEl("div", { "data-erga-noedit": "" }, [new MiniText("v1")])]);
            nextDoc = makeMiniDoc([], [new MiniEl("div", { "data-erga-noedit": "" }, [new MiniText("v2")])]);
          } else if (plan.kind === "stylesheet-attr-removed") {
            liveDoc = makeMiniDoc([new MiniEl("link", { rel: "stylesheet", href: "/s.css", media: "print" })], []);
            nextDoc = makeMiniDoc([new MiniEl("link", { rel: "stylesheet", href: "/s.css", title: "main" })], []);
          } else if (plan.kind === "erga-nodes-preserved") {
            liveDoc = makeMiniDoc(
              [new MiniEl("style", { "data-erga": "room" }, [new MiniText("keep")])],
              [new MiniEl("erga-caret"), new MiniEl("p", {}, [new MiniText("a")])]
            );
            nextDoc = makeMiniDoc([], [new MiniEl("p", {}, [new MiniText("b")])]);
          } else if (plan.kind === "style-meta-svg-reorder") {
            liveDoc = makeMiniDoc(
              [
                new MiniEl("meta", { name: "desc", content: "old" }),
                new MiniEl("style", {}, [new MiniText("a{}")]),
                new MiniEl("meta", { name: "drop", content: "1" }),
              ],
              [
                new MiniEl("p", { id: "a" }, [new MiniText("A")]),
                new MiniEl("p", { id: "b" }, [new MiniText("B")]),
                new MiniEl("svg", {}, [new MiniEl("circle", { r: "1" })]),
                new MiniEl("span", {}, [new MiniText("gone")]),
              ]
            );
            nextDoc = makeMiniDoc(
              [
                new MiniEl("meta", { name: "desc", content: "new" }),
                new MiniEl("style", {}, [new MiniText("b{}")]),
                new MiniEl("meta", { property: "og:t", content: "hi" }),
              ],
              [
                new MiniEl("p", { id: "b" }, [new MiniText("B2")]),
                new MiniEl("p", { id: "a" }, [new MiniText("A2")]),
                new MiniEl("svg", {}, [new MiniEl("circle", { r: "2" })]),
                new MiniEl("div", {}, [new MiniText("added")]),
              ]
            );
          }

          g.DOMParser = class FakeDOMParser {
            parseFromString() {
              return nextDoc;
            }
          };
          const ok = patchDocumentHtml(liveDoc as unknown as Document, "<html></html>", (href) => href);
          obs("reach", ok ? "patched" : "reloaded");
          obs("out", {
            ok,
            title: liveDoc.title,
            bodyHtml: liveDoc.body.innerHTML,
            headHtml: liveDoc.head.innerHTML,
            linkMedia: liveDoc.head.querySelector("link")?.getAttribute("media") ?? null,
            linkTitle: liveDoc.head.querySelector("link")?.getAttribute("title") ?? null,
          });
        } finally {
          g.DOMParser = origParser;
        }
      },
    },
  ],
  check: (plan, trace) => {
    const out = obsOf(trace, "out") as {
      ok: boolean;
      title: string;
      bodyHtml: string;
      headHtml: string;
      linkMedia: string | null;
      linkTitle: string | null;
    };
    const mustReload =
      plan.kind === "script-nomodule-diff" ||
      plan.kind === "script-content-diff" ||
      plan.kind === "base-diff" ||
      plan.kind === "opaque-canvas-attr-diff" ||
      plan.kind === "noedit-changed-reload";
    if (out.ok === mustReload) {
      return violation("page-runtime.reader.viewer-patch.law", "out", `patchDocumentHtml returned ${out.ok} for ${plan.kind}`, {
        actual: out.ok,
        expected: !mustReload,
      });
    }
    if (plan.kind === "text-and-attr") {
      if (
        out.title !== "New" ||
        !out.bodyHtml.includes('style="color:red"') ||
        out.bodyHtml.includes("data-old") ||
        !out.bodyHtml.includes('class="hi"') ||
        !out.bodyHtml.includes(">new<")
      ) {
        return violation("page-runtime.reader.viewer-patch.law", "out", "text-and-attr patch mismatch", {
          actual: out,
          expected: "New, runtime style kept, data-old removed, class=hi, new",
        });
      }
    }
    if (plan.kind === "stylesheet-attr-removed" && (out.linkMedia !== null || out.linkTitle !== "main")) {
      return violation("page-runtime.reader.viewer-patch.law", "out", "stylesheet attrs not synced cleanly", {
        actual: out,
        expected: { linkMedia: null, linkTitle: "main" },
      });
    }
    if (plan.kind === "erga-nodes-preserved" && (!out.bodyHtml.includes("<erga-caret>") || !out.headHtml.includes('data-erga="room"'))) {
      return violation("page-runtime.reader.viewer-patch.law", "out", "Erga nodes were stripped", {
        actual: out,
        expected: "erga nodes preserved",
      });
    }
    if (plan.kind === "noedit-empty-preserved" && !out.bodyHtml.includes("<span>runtime</span>")) {
      return violation("page-runtime.reader.viewer-patch.law", "out", "runtime widget content wiped", {
        actual: out.bodyHtml,
        expected: "runtime span",
      });
    }
    if (plan.kind === "style-meta-svg-reorder") {
      const wantBody = '<p id="b">B2</p><p id="a">A2</p><svg><circle r="2"></circle></svg><div>added</div>';
      const wantHead = '<meta name="desc" content="new"></meta><style>b{}</style><meta property="og:t" content="hi"></meta>';
      if (out.bodyHtml !== wantBody || out.headHtml !== wantHead) {
        return violation("page-runtime.reader.viewer-patch.law", "out", "style-meta-svg-reorder output mismatch", {
          actual: { body: out.bodyHtml, head: out.headHtml },
          expected: { body: wantBody, head: wantHead },
        });
      }
    }
    return pass;
  },
  determinism: true,
});
