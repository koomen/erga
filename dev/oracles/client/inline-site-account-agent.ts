// Oracles for inline account/site/LLM/username/agent-toggle scripts + agent-logo:
//   - client/inline/site-llm.ts
//   - client/inline/username.ts
//   - client/inline/account-menu.ts
//   - client/inline/site-controls.ts
//   - client/inline/agent-toggle.ts
//   - client/common/agent-logo.ts
// Imported by dev/oracles/client/client-machines.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { keptLogo, keptName, showLogo, showName } from "../../../client/common/agent-logo.ts";
import accountMenu from "../../../client/inline/account-menu.ts";
import agentToggle from "../../../client/inline/agent-toggle.ts";
import siteControls from "../../../client/inline/site-controls.ts";
import siteLlm from "../../../client/inline/site-llm.ts";
import username from "../../../client/inline/username.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { type DomEl, makeEnv, mkEv } from "./inline-dom-harness.ts";

// ================================================================ 1. site-llm.ts & username.ts

const SiteLlmUserSchema = Schema.Struct({
  customDomain: Schema.Boolean,
  usernameOk: Schema.Boolean,
  staleRace: Schema.Boolean,
});
type SiteLlmUserHistory = typeof SiteLlmUserSchema.Type;

defineOracle({
  id: "client.inline.site-llm-and-username",
  owns: ["client/inline/site-llm.ts", "client/inline/username.ts"],
  law: {
    id: "site-llm-and-username-check",
    statement:
      "siteLlm wires window.ergaLLM (passing doc, token, base, and custom-domain vs Erga-domain back URL to llmFetch) and window.erga (origin/page); username debounces input by 250 ms, trims/lowercases, skips empty or duplicate names, shows availability or error class, and drops stale out-of-order responses.",
    authority: "client/inline/site-llm.ts, client/inline/username.ts",
  },
  arbitrary: Arbitrary.schema(SiteLlmUserSchema),
  histories: {
    fixedSeeds: [3901, 3902],
    runs: 10,
    fixed: [
      {
        name: "site-llm-custom-domain-and-username-free",
        enters: ["llm:custom", "user:free"],
        history: { customDomain: true, usernameOk: true, staleRace: false },
      },
      {
        name: "site-llm-erga-domain-and-username-stale-race",
        enters: ["llm:erga", "user:taken", "user:stale-dropped"],
        history: { customDomain: false, usernameOk: false, staleRace: true },
      },
    ],
  },
  states: ["llm:custom", "llm:erga", "user:free", "user:taken", "user:stale-dropped"],
  model: (h: SiteLlmUserHistory) => ({
    pageOrigin: "https://site.example.com",
    pageName: h.customDomain ? "docs.html" : "index.html",
    llmUrl: h.customDomain ? "/_erga/api/llm" : "/api/llm",
    llmToken: "tok-99",
    llmDoc: "doc-s1",
    signInBack: h.customDomain ? "/about?tab=1#sec" : "/ada/doc-s1#sec",
    timerMs: 250,
    hintText: h.usernameOk ? '"grace" is free.' : "Already taken",
    hintError: !h.usernameOk,
    fetchCount: h.staleRace ? 2 : 1,
    dupSkipped: true,
    emptySkipped: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const llmReqs: Array<{ url: string; body: Record<string, unknown> | null }> = [];
        const userResolvers: Array<(r: Response) => void> = [];
        const userUrls: string[] = [];
        const env = makeEnv({
          origin: "https://site.example.com",
          pathname: "/about",
          search: "?tab=1",
          hash: "#sec",
          fetchHandler: async (url, init) => {
            if (url.includes("/api/llm")) {
              const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
              llmReqs.push({ url, body });
              if (body?.system == "sign")
                return new Response(
                  JSON.stringify({
                    error: "Sign in",
                    code: "sign_in",
                    providers: [{ id: "google", label: "Google" }],
                  }),
                  { status: 401, headers: { "Content-Type": "application/json" } }
                );
              return Response.json({ text: "ok" });
            }
            if (url.startsWith("/auth/username?check=")) {
              userUrls.push(url);
              return await new Promise<Response>((res) => userResolvers.push(res));
            }
            return new Response("{}", { status: 200 });
          },
        });
        try {
          // 1. site-llm.ts
          if (h.customDomain) siteLlm("doc-s1", "tok-99", "/ada/doc-s1", "/_erga", "docs.html");
          else siteLlm("doc-s1", "tok-99", "/ada/doc-s1");
          observe("reach", h.customDomain ? "llm:custom" : "llm:erga");

          const g = globalThis as unknown as {
            ergaLLM: { ask: (o: { system?: string; messages: Array<{ role: string; content: string }> }) => Promise<{ text: string }> };
            erga: { address: string; page: string; url: (rel: string) => string };
          };
          const relUrlOk = g.erga.url("guide.html") == "https://site.example.com/guide";
          await g.ergaLLM.ask({ messages: [{ role: "user", content: "hi" }] });
          await g.ergaLLM.ask({ system: "sign", messages: [{ role: "user", content: "hi" }] }).catch(() => null);
          const provHtml = env.doc.querySelector("erga-sign-in")?.shadowRoot?.querySelector(".providers")?.innerHTML ?? "";
          const backMatch = /next=([^"&]+)/.exec(provHtml);
          const signInBack = backMatch ? decodeURIComponent(backMatch[1]!) : "";

          // 2. username.ts
          const inp = env.doc.createElement("input");
          inp.id = "username";
          const hint = env.doc.createElement("span");
          hint.id = "username-hint";
          env.doc.body.append(inp, hint);
          username();

          // Empty input skipped
          inp.value = "   ";
          inp.dispatchEvent(mkEv("input"));
          const tEmpty = [...env.timers.values()][0];
          const timerMs = tEmpty?.ms ?? -1;
          tEmpty?.fn();
          env.timers.clear();
          const emptySkipped = userUrls.length == 0;

          // Rapid typing clears previous timer; stale out-of-order response dropped
          if (h.staleRace) {
            inp.value = "  Ada ";
            inp.dispatchEvent(mkEv("input"));
            [...env.timers.values()][0]?.fn();
            env.timers.clear();
            inp.value = " GRACE ";
            inp.dispatchEvent(mkEv("input"));
            [...env.timers.values()][0]?.fn();
            env.timers.clear();
            // Resolve newer ("grace") first, then older ("ada") second
            userResolvers[1]?.(Response.json(h.usernameOk ? { ok: true } : { ok: false, problem: "Already taken" }));
            for (let i = 0; i < 6; i++) await Promise.resolve();
            userResolvers[0]?.(Response.json({ ok: true }));
            for (let i = 0; i < 6; i++) await Promise.resolve();
            observe("reach", "user:stale-dropped");
          } else {
            inp.value = "wrong-canceled";
            inp.dispatchEvent(mkEv("input"));
            inp.value = " GRACE ";
            inp.dispatchEvent(mkEv("input"));
            [...env.timers.values()][0]?.fn();
            env.timers.clear();
            userResolvers[0]?.(Response.json(h.usernameOk ? { ok: true } : { ok: false, problem: "Already taken" }));
            for (let i = 0; i < 6; i++) await Promise.resolve();
          }
          // Duplicate name skipped
          const beforeDup = userUrls.length;
          inp.value = "grace";
          inp.dispatchEvent(mkEv("input"));
          [...env.timers.values()][0]?.fn();
          env.timers.clear();
          const dupSkipped = userUrls.length == beforeDup;

          observe("reach", h.usernameOk ? "user:free" : "user:taken");
          observe("res", {
            pageOrigin: relUrlOk ? g.erga.address : "bad-url",
            pageName: g.erga.page,
            llmUrl: llmReqs[0]?.url ?? "",
            llmToken: llmReqs[0]?.body?.token ?? "",
            llmDoc: llmReqs[0]?.body?.document ?? "",
            signInBack,
            timerMs,
            hintText: hint.textContent,
            hintError: hint.classList.contains("error"),
            fetchCount: userUrls.length,
            dupSkipped,
            emptySkipped,
          });
        } finally {
          env.teardown();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "res")?.value;
    return differs("site-llm-and-username-check", "res", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "stale-username-overwrite-caught",
      law: "site-llm-and-username-check",
      history: "site-llm-erga-domain-and-username-stale-race",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "res"
            ? { ...o, value: { ...(o.value as Record<string, unknown>), hintText: '"ada" is free.', hintError: false } }
            : o
        ),
    },
  ],
});

// ================================================================ 2. account-menu.ts & site-controls.ts

const ControlsSchema = Schema.Struct({
  signedIn: Schema.Boolean,
  shadowMode: Schema.Literals(["existing-shadow", "template-fallback", "no-template"]),
  bgSource: Schema.Literals(["root-dark", "body-white", "transparent-dark-scheme", "transparent-light-scheme"]),
});
type ControlsHistory = typeof ControlsSchema.Type;

defineOracle({
  id: "client.inline.account-and-site-controls",
  owns: ["client/inline/account-menu.ts", "client/inline/site-controls.ts"],
  law: {
    id: "account-menu-and-site-controls",
    statement:
      "accountMenu opens/closes the account menu with focus/aria-expanded, closes on link click/outside pointerdown/Escape/blur, tracks mouse-only [data-tip] pointer coords, and installs quick-search only when signed in; siteControls attaches declarative shadow fallback, hoists host to documentElement, tracks --erga-scrollbar, classifies --erga-band luminance/scheme into page-dark/page-light/page-white, and runs shadow-root account menu & tooltips.",
    authority: "client/inline/account-menu.ts, client/inline/site-controls.ts",
  },
  arbitrary: Arbitrary.schema(ControlsSchema),
  histories: {
    fixedSeeds: [3903, 3904],
    runs: 14,
    fixed: [
      {
        name: "controls-signed-in-existing-shadow-root-dark",
        enters: ["acc:open-close", "site:shadow-ready", "site:band-dark"],
        history: { signedIn: true, shadowMode: "existing-shadow", bgSource: "root-dark" },
      },
      {
        name: "controls-signed-out-template-fallback-body-white",
        enters: ["acc:open-close", "site:template-fallback", "site:band-white"],
        history: { signedIn: false, shadowMode: "template-fallback", bgSource: "body-white" },
      },
      {
        name: "controls-transparent-dark-scheme",
        enters: ["site:band-scheme"],
        history: { signedIn: true, shadowMode: "existing-shadow", bgSource: "transparent-dark-scheme" },
      },
      {
        name: "controls-no-template-aborts-cleanly",
        enters: ["site:no-template"],
        history: { signedIn: false, shadowMode: "no-template", bgSource: "transparent-light-scheme" },
      },
    ],
  },
  states: [
    "acc:open-close",
    "site:shadow-ready",
    "site:template-fallback",
    "site:no-template",
    "site:band-dark",
    "site:band-white",
    "site:band-scheme",
  ],
  model: (h: ControlsHistory) => {
    const mounted = h.shadowMode != "no-template";
    const bandMap: Record<ControlsHistory["bgSource"], { bg: string; dark: boolean; light: boolean; white: boolean }> = {
      "root-dark": { bg: "rgb(15, 20, 25)", dark: true, light: false, white: false },
      "body-white": { bg: "rgb(252, 252, 252)", dark: false, light: true, white: true },
      "transparent-dark-scheme": { bg: "Canvas", dark: true, light: false, white: false },
      "transparent-light-scheme": { bg: "Canvas", dark: false, light: true, white: true },
    };
    const b = bandMap[h.bgSource];
    return {
      accMenuFlowOk: true,
      accTipMouseOk: true,
      accTipTouchIgnored: true,
      siteMounted: mounted,
      siteHoisted: mounted,
      siteScrollbar: mounted ? "16px" : "",
      siteBand: mounted ? b.bg : "",
      siteDark: mounted ? b.dark : false,
      siteLight: mounted ? b.light : false,
      siteWhite: mounted ? b.white : false,
      siteMenuOk: mounted,
      siteTipOk: mounted,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const env = makeEnv({
          innerWidth: 1216,
          clientWidth: 1200,
          darkMode: h.bgSource == "transparent-dark-scheme",
        });
        try {
          // 1. account-menu.ts
          const accRoot = env.doc.createElement("div");
          accRoot.className = "erga-account";
          if (h.signedIn) accRoot.dataset.ergaAccount = "in";
          const accBtn = env.doc.createElement("button");
          accBtn.className = "erga-account-btn";
          const accMenuEl = env.doc.createElement("div");
          accMenuEl.className = "erga-account-menu";
          accMenuEl.hidden = true;
          const accLink = env.doc.createElement("a");
          accLink.href = "#settings";
          accMenuEl.append(accLink);
          accRoot.append(accBtn, accMenuEl);
          const accStyle = env.doc.createElement("style");
          const accScript = env.doc.createElement("script");
          env.doc.body.append(accRoot, accStyle, accScript);
          env.doc.currentScript = accScript;

          accountMenu();

          // Open via button click -> focuses first link; clicking non-link inside menu & inside pointerdown keep it open
          accBtn.click();
          const opened = !accMenuEl.hidden && accBtn.getAttribute("aria-expanded") == "true" && env.doc.activeElement == accLink;
          accMenuEl.dispatchEvent(mkEv("click", { target: accMenuEl }));
          env.doc.dispatchEvent(mkEv("pointerdown", { target: accBtn }));
          const stayedOpen = !accMenuEl.hidden;
          // Click link inside menu closes it
          accMenuEl.dispatchEvent(mkEv("click", { target: accLink }));
          const closedByLink = accMenuEl.hidden && accBtn.getAttribute("aria-expanded") == "false";
          // Escape when already closed does NOT focus accBtn
          env.doc.activeElement = env.doc.body;
          env.doc.dispatchEvent(mkEv("keydown", { key: "Escape" }));
          const escClosedNoop = env.doc.activeElement == env.doc.body;
          // Reopen & Escape closes + focuses button; non-Escape key leaves open
          accBtn.click();
          env.doc.dispatchEvent(mkEv("keydown", { key: "a" }));
          const otherKeyStayed = !accMenuEl.hidden;
          env.doc.dispatchEvent(mkEv("keydown", { key: "Escape" }));
          const closedByEsc = accMenuEl.hidden && env.doc.activeElement == accBtn;
          // Reopen & outside pointerdown closes
          accBtn.click();
          env.doc.dispatchEvent(mkEv("pointerdown", { target: env.doc.body }));
          const closedByOutside = accMenuEl.hidden;
          // Reopen & blur closes
          accBtn.click();
          env.dispatchWindow(mkEv("blur"));
          const closedByBlur = accMenuEl.hidden;
          // Quick-search installed ONLY when signed in
          const quickSearchGuarded = Boolean((globalThis as Record<string, unknown>).ergaQuickSearch) == h.signedIn;
          delete (globalThis as Record<string, unknown>).ergaQuickSearch;
          const accMenuFlowOk =
            opened &&
            stayedOpen &&
            closedByLink &&
            escClosedNoop &&
            otherKeyStayed &&
            closedByEsc &&
            closedByOutside &&
            closedByBlur &&
            quickSearchGuarded;
          if (accMenuFlowOk) observe("reach", "acc:open-close");

          // Tooltip mouse vs touch
          const tipEl = env.doc.createElement("button");
          tipEl.setAttribute("data-tip", "Hello");
          tipEl.rect = { left: 100, top: 40, right: 160, bottom: 70, width: 60, height: 30 };
          env.doc.body.append(tipEl);
          env.doc.dispatchEvent(mkEv("pointermove", { pointerType: "touch", target: tipEl, clientX: 150, clientY: 55 }));
          const accTipTouchIgnored = tipEl.style.getPropertyValue("--tip-x") == "";
          env.doc.dispatchEvent(mkEv("pointermove", { pointerType: "mouse", target: tipEl, clientX: 120, clientY: 50 }));
          const accTipMouseOk = tipEl.style.getPropertyValue("--tip-x") == "14px" && tipEl.style.getPropertyValue("--tip-y") == "40px";

          // 2. site-controls.ts
          if (h.bgSource == "root-dark") env.doc.documentElement.style.backgroundColor = "rgb(15, 20, 25)";
          else if (h.bgSource == "body-white") {
            env.doc.documentElement.style.backgroundColor = "rgba(0, 0, 0, 0)";
            env.doc.body.style.backgroundColor = "rgb(252, 252, 252)";
          } else {
            env.doc.documentElement.style.backgroundColor = "transparent";
            env.doc.body.style.backgroundColor = "";
          }

          const host = env.doc.createElement("div");
          const buildShadowInterior = (container: DomEl) => {
            const sAcc = env.doc.createElement("div");
            sAcc.className = "erga-account";
            if (h.signedIn) sAcc.dataset.ergaAccount = "in";
            const sBtn = env.doc.createElement("button");
            const sMenu = env.doc.createElement("div");
            sMenu.className = "erga-account-menu";
            sMenu.hidden = true;
            const sLink = env.doc.createElement("a");
            sMenu.append(sLink);
            sAcc.append(sBtn, sMenu);
            const sTip = env.doc.createElement("button");
            sTip.setAttribute("data-tip", "Site");
            sTip.rect = { left: 20, top: 10, right: 80, bottom: 40, width: 60, height: 30 };
            const sBar = env.doc.createElement("div");
            sBar.className = "erga-view-buttons";
            container.append(sAcc, sBar, sTip);
          };

          if (h.shadowMode == "existing-shadow") {
            const sr = host.attachShadow({ mode: "open" });
            buildShadowInterior(sr);
          } else if (h.shadowMode == "template-fallback") {
            const tpl = env.doc.createElement("template");
            buildShadowInterior(tpl.tplContent!);
            host.append(tpl);
          }

          const siteScript = env.doc.createElement("script");
          env.doc.body.append(host, siteScript);
          env.doc.currentScript = siteScript;

          siteControls();

          const siteMounted = !!host.shadowRoot;
          if (!siteMounted) observe("reach", "site:no-template");
          else {
            observe("reach", h.shadowMode == "existing-shadow" ? "site:shadow-ready" : "site:template-fallback");
            observe(
              "reach",
              h.bgSource == "root-dark" ? "site:band-dark" : h.bgSource == "body-white" ? "site:band-white" : "site:band-scheme"
            );
          }

          let siteMenuOk = false;
          let siteTipOk = false;
          if (host.shadowRoot) {
            const sBtn = host.shadowRoot.querySelector(".erga-account button")!;
            const sMenu = host.shadowRoot.querySelector(".erga-account-menu")!;
            const sTip = host.shadowRoot.querySelector("[data-tip]")!;
            sBtn.click();
            const sOpen = !sMenu.hidden;
            // Inside shadow click stays open, outside closes
            env.doc.dispatchEvent(mkEv("pointerdown", { target: sBtn }));
            const stayed = !sMenu.hidden;
            env.doc.dispatchEvent(mkEv("pointerdown", { target: env.doc.body }));
            const sClosedOut = sMenu.hidden;
            sBtn.click();
            env.doc.dispatchEvent(mkEv("keydown", { key: "Escape" }));
            const sClosedEsc = sMenu.hidden && env.doc.activeElement == sBtn;
            sBtn.click();
            env.dispatchWindow(mkEv("blur"));
            const sClosedBlur = sMenu.hidden;
            siteMenuOk =
              sOpen &&
              stayed &&
              sClosedOut &&
              sClosedEsc &&
              sClosedBlur &&
              Boolean((globalThis as Record<string, unknown>).ergaQuickSearch) == h.signedIn;

            host.shadowRoot.dispatchEvent(mkEv("pointermove", { pointerType: "touch", target: sTip, clientX: 50, clientY: 20 }));
            const sTipTouchIgnored = sTip.style.getPropertyValue("--tip-x") == "";
            host.shadowRoot.dispatchEvent(mkEv("pointermove", { pointerType: "mouse", target: sTip, clientX: 50, clientY: 20 }));
            // Resize/load updates --erga-scrollbar; dark scheme change updates band when transparent
            env.doc.documentElement.clientWidth = 1208;
            env.dispatchWindow(mkEv("resize"));
            const sbResized = host.style.getPropertyValue("--erga-scrollbar") == "8px";
            env.doc.documentElement.clientWidth = 1200;
            env.dispatchWindow(mkEv("load"));
            const sbLoaded = host.style.getPropertyValue("--erga-scrollbar") == "16px";
            if (h.bgSource == "transparent-dark-scheme") {
              env.darkMode = false;
              for (const fn of env.darkChangeListeners) fn();
              env.darkMode = true;
              for (const fn of env.darkChangeListeners) fn();
            }
            siteTipOk =
              sTipTouchIgnored &&
              sTip.style.getPropertyValue("--tip-x") == "24px" &&
              sTip.style.getPropertyValue("--tip-y") == "40px" &&
              sbResized &&
              sbLoaded;
          }

          observe("res", {
            accMenuFlowOk,
            accTipMouseOk,
            accTipTouchIgnored,
            siteMounted,
            siteHoisted: host.parentElement == env.doc.documentElement,
            siteScrollbar: host.style.getPropertyValue("--erga-scrollbar"),
            siteBand: host.style.getPropertyValue("--erga-band"),
            siteDark: host.classList.contains("page-dark"),
            siteLight: host.classList.contains("page-light"),
            siteWhite: host.classList.contains("page-white"),
            siteMenuOk,
            siteTipOk,
          });
        } finally {
          env.teardown();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "res")?.value;
    return differs("account-menu-and-site-controls", "res", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "band-tone-inversion-caught",
      law: "account-menu-and-site-controls",
      history: "controls-signed-in-existing-shadow-root-dark",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "res" ? { ...o, value: { ...(o.value as Record<string, unknown>), siteDark: false, siteLight: true } } : o
        ),
    },
  ],
});

// ================================================================ 3. agent-toggle.ts & agent-logo.ts

const AgentToggleSchema = Schema.Struct({
  hasDoc: Schema.Boolean,
  narrow: Schema.Boolean,
  drawnMatch: Schema.Literals(["match-bottom", "match-scrolled-delayed", "wrong-person", "wrong-doc"]),
  customBrand: Schema.Boolean,
  storageThrows: Schema.Boolean,
});
type AgentToggleHistory = typeof AgentToggleSchema.Type;

defineOracle({
  id: "client.inline.agent-toggle-and-logo",
  owns: ["client/inline/agent-toggle.ts", "client/common/agent-logo.ts"],
  law: {
    id: "agent-toggle-and-logo-isolation",
    statement:
      "agentToggle restores open state (closed on narrow phones), exposes window.ergaAgent, sets --agent-w outside documents, draws cached panel HTML/scroll ONLY when both person and doc match (deferring scroll until overflowY is auto), handles close/fab/Escape/Cmd+J with pointer focus ring hygiene, and restores/clears custom logo and display name via agent-logo.",
    authority: "client/inline/agent-toggle.ts, client/common/agent-logo.ts",
  },
  arbitrary: Arbitrary.schema(AgentToggleSchema),
  histories: {
    fixedSeeds: [3905, 3906],
    runs: 16,
    fixed: [
      {
        name: "agent-doc-match-bottom-brand",
        enters: ["at:drawn", "at:brand", "at:keys"],
        history: { hasDoc: true, narrow: false, drawnMatch: "match-bottom", customBrand: true, storageThrows: false },
      },
      {
        name: "agent-nodoc-scrolled-delayed-resize",
        enters: ["at:drawn", "at:delayed-scroll", "at:no-doc"],
        history: { hasDoc: false, narrow: false, drawnMatch: "match-scrolled-delayed", customBrand: false, storageThrows: false },
      },
      {
        name: "agent-wrong-person-never-leaks",
        enters: ["at:isolated"],
        history: { hasDoc: true, narrow: false, drawnMatch: "wrong-person", customBrand: false, storageThrows: false },
      },
      {
        name: "agent-narrow-starts-closed-storage-throws",
        enters: ["at:narrow", "at:isolated"],
        history: { hasDoc: true, narrow: true, drawnMatch: "wrong-doc", customBrand: true, storageThrows: true },
      },
    ],
  },
  states: ["at:drawn", "at:delayed-scroll", "at:isolated", "at:brand", "at:narrow", "at:no-doc", "at:keys"],
  model: (h: AgentToggleHistory) => {
    const canDraw = !h.storageThrows && (h.drawnMatch == "match-bottom" || h.drawnMatch == "match-scrolled-delayed");
    const hasBrand = !h.storageThrows && h.customBrand;
    return {
      initOpen: !h.narrow,
      agentWidthSet: !h.hasDoc,
      agentUnhidden: true,
      noMotionCleared: true,
      drawnLogInjected: canDraw,
      drawnScrollTop: !canDraw ? 0 : h.drawnMatch == "match-bottom" ? 500 : 123,
      drawnDataBack: canDraw && h.drawnMatch == "match-scrolled-delayed",
      brandApplied: hasBrand,
      brandResetOk: true,
      interactionsOk: true,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const docId = h.hasDoc ? "doc-a1" : null;
        const initStorage: Record<string, string> = {};
        if (h.customBrand) {
          initStorage["erga:agent-logo"] = "https://cdn.example.com/logo.svg";
          initStorage["erga:agent-name"] = "Atlas";
        }
        const drawn = {
          person: h.drawnMatch == "wrong-person" ? "mallory" : "ada",
          doc: h.drawnMatch == "wrong-doc" ? "other-doc" : docId,
          log: "<p>cached turn</p>",
          times: "48px",
          model: "<span>model-x</span>",
          thread: "th-9",
          top: 123,
          bottom: h.drawnMatch == "match-bottom",
        };
        const env = makeEnv({
          docId: docId ?? undefined,
          narrow: h.narrow,
          storageThrows: h.storageThrows,
          initialStorage: initStorage,
          initialSession: { "erga:agent-panel": JSON.stringify(drawn) },
        });
        try {
          const agent = env.doc.createElement("aside");
          agent.id = "agent";
          agent.hidden = true;
          agent.dataset.person = "ada";
          const card = env.doc.createElement("div");
          card.className = "agent-card";
          const log = env.doc.createElement("div");
          log.id = "agent-log";
          log.scrollHeight = 500;
          log.style.overflowY = h.drawnMatch == "match-scrolled-delayed" ? "visible" : "auto";
          const model = env.doc.createElement("div");
          model.id = "agent-model";
          const closeBtn = env.doc.createElement("button");
          closeBtn.id = "agent-close";
          const input = env.doc.createElement("textarea");
          input.id = "agent-input";
          card.append(log, model, closeBtn, input);
          agent.append(card);
          const fab = env.doc.createElement("button");
          fab.id = "agent-fab";
          const mark = env.doc.createElement("svg");
          mark.className = "erga-mark";
          fab.append(mark);
          env.doc.body.append(agent, fab);

          let layoutEarlyCalls = 0;
          (globalThis as Record<string, unknown>).ergaLayoutEarly = () => {
            layoutEarlyCalls++;
          };

          agentToggle();

          const initOpen = env.doc.body.classList.contains("agent-open") && card.inert == !initOpenCheck(env.doc.body);
          const agentWidthSet = env.doc.documentElement.style.getPropertyValue("--agent-w") != "";
          const agentUnhidden = !agent.hidden;
          if (!h.hasDoc) observe("reach", "at:no-doc");
          if (h.narrow) observe("reach", "at:narrow");

          // Two RAFs clear no-motion
          const hadNoMotion = env.doc.body.classList.contains("no-motion");
          env.flushRaf();
          env.flushRaf();
          const noMotionCleared = hadNoMotion && !env.doc.body.classList.contains("no-motion");

          // Delayed scroll via ResizeObserver once overflowY becomes "auto"
          if (h.drawnMatch == "match-scrolled-delayed" && !h.storageThrows) {
            env.triggerResize(); // still visible -> does not disconnect
            log.style.overflowY = "auto";
            env.triggerResize();
            observe("reach", "at:delayed-scroll");
          }

          const drawnLogInjected =
            log.innerHTML == "<p>cached turn</p>" &&
            model.innerHTML == "<span>model-x</span>" &&
            agent.dataset.thread == "th-9" &&
            log.style.getPropertyValue("--time-w") == "48px";
          observe("reach", drawnLogInjected ? "at:drawn" : "at:isolated");

          // Check custom brand restored & agent-logo full update/null-reset paths
          const logoImg = fab.querySelector("img.agent-logo");
          const brandApplied =
            logoImg?.src == "https://cdn.example.com/logo.svg" &&
            logoImg?.alt == "" &&
            mark.style.display == "none" &&
            fab.getAttribute("aria-label") == "Open Atlas (⌘J)" &&
            fab.getAttribute("title") == "Atlas  ⌘J" &&
            input.getAttribute("placeholder") == "Ask Atlas…" &&
            input.getAttribute("aria-label") == "Message Atlas" &&
            agent.getAttribute("aria-label") == "Atlas";
          if (brandApplied) observe("reach", "at:brand");

          showLogo("https://cdn.example.com/logo.svg"); // same-src idempotent
          showLogo("https://cdn.example.com/logo2.svg");
          const img2 = fab.querySelector("img.agent-logo");
          const kept2 =
            img2?.src == "https://cdn.example.com/logo2.svg" &&
            fab.querySelectorAll("img.agent-logo").length == 1 &&
            (h.storageThrows || keptLogo() == "https://cdn.example.com/logo2.svg");
          showLogo(null);
          showName(null);
          const brandResetOk =
            kept2 &&
            !fab.querySelector("img.agent-logo") &&
            mark.style.display == "" &&
            fab.getAttribute("aria-label") == "Open the agent (⌘J)" &&
            fab.getAttribute("title") == "Agent  ⌘J" &&
            input.getAttribute("placeholder") == "Ask the agent…" &&
            input.getAttribute("aria-label") == "Message the agent" &&
            agent.getAttribute("aria-label") == "Agent" &&
            (h.storageThrows || (keptLogo() == null && keptName() == null));

          // Interactions: close button (pointer detail=1 -> by-pointer, keyboard detail=0 -> no by-pointer, blur clears), fab click, Escape, Cmd/Ctrl+J
          const api = (
            globalThis as unknown as {
              ergaAgent: { show(o: boolean, opts?: { focus?: boolean; persist?: boolean }): void; open(): boolean };
            }
          ).ergaAgent;
          api.show(true, { focus: false, persist: false });
          const shownNoFocus = env.customEvents.some(
            (e) => e.type == "erga:agent-shown" && (e.detail as { focus?: boolean })?.focus === false
          );
          api.show(true, { persist: false });
          const shownEventOk =
            shownNoFocus && env.customEvents.some((e) => e.type == "erga:agent-shown" && (e.detail as { focus?: boolean })?.focus === true);
          closeBtn.click(0);
          const closedByKey = !api.open() && !fab.classList.contains("by-pointer");
          api.show(true, { persist: false });
          closeBtn.click(1);
          const closedByPointer = !api.open() && fab.classList.contains("by-pointer") && env.doc.activeElement == fab;
          fab.dispatchEvent(mkEv("blur"));
          const blurCleared = !fab.classList.contains("by-pointer");
          fab.click();
          const fabOpened = api.open() && fab.getAttribute("aria-expanded") == "true" && !card.inert;
          const escPrev = mkEv("keydown", { key: "Escape" });
          escPrev.preventDefault();
          agent.dispatchEvent(escPrev);
          const escPrevIgnored = api.open();
          const escEv = mkEv("keydown", { key: "Escape" });
          agent.dispatchEvent(escEv);
          const escClosed = escEv.defaultPrevented && !api.open() && fab.getAttribute("aria-expanded") == "false" && card.inert;
          const cmdShiftJ = mkEv("keydown", { key: "j", metaKey: true, shiftKey: true, altKey: false });
          env.doc.dispatchEvent(cmdShiftJ);
          const cmdAltJ = mkEv("keydown", { key: "j", ctrlKey: true, shiftKey: false, altKey: true });
          env.doc.dispatchEvent(cmdAltJ);
          const ctrlJ = mkEv("keydown", { key: "J", ctrlKey: true, shiftKey: false, altKey: false });
          env.doc.dispatchEvent(ctrlJ);
          const cmdJOpened = !cmdShiftJ.defaultPrevented && !cmdAltJ.defaultPrevented && ctrlJ.defaultPrevented && api.open();
          const layoutCalledWhenWide = h.narrow ? layoutEarlyCalls == 0 : layoutEarlyCalls > 0;
          const interactionsOk =
            shownEventOk &&
            closedByKey &&
            closedByPointer &&
            blurCleared &&
            fabOpened &&
            escPrevIgnored &&
            escClosed &&
            cmdJOpened &&
            layoutCalledWhenWide;
          if (interactionsOk) observe("reach", "at:keys");

          observe("res", {
            initOpen,
            agentWidthSet,
            agentUnhidden,
            noMotionCleared,
            drawnLogInjected,
            drawnScrollTop: log.scrollTop,
            drawnDataBack: log.hasAttribute("data-back"),
            brandApplied,
            brandResetOk,
            interactionsOk,
          });
        } finally {
          env.teardown();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "res")?.value;
    return differs("agent-toggle-and-logo-isolation", "res", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "cross-person-panel-leak-caught",
      law: "agent-toggle-and-logo-isolation",
      history: "agent-wrong-person-never-leaks",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "res" ? { ...o, value: { ...(o.value as Record<string, unknown>), drawnLogInjected: true } } : o
        ),
    },
  ],
});

function initOpenCheck(body: DomEl) {
  return body.classList.contains("agent-open");
}
