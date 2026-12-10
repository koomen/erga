// Erga Oracles for Client Shell Core UI, Opening, Agent Context & Alerts:
//   - client/shell/shell.ts
//   - client/shell/toast.ts
//   - client/shell/opening.ts
//   - client/shell/agent-context.ts
//   - client/shell/alerts.ts
// Imported by dev/oracles/client/client-editor-socket.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import type { Hello } from "../../../contracts/http/document.ts";
import type { Shell } from "../../../client/shell/shell.ts";
import { DISMISS, FIX } from "../../../shared/browser/alerts.ts";
import { FIX_ALL_REPORTED, FIX_REPORTED } from "../../../shared/page-report.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { mountEnv } from "./admin-dom-harness.ts";

let shellUiLock: Promise<void> = Promise.resolve();
export async function withShellUiLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const prev = shellUiLock;
  shellUiLock = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

type ShellMods = {
  shell: typeof import("../../../client/shell/shell.ts");
  toast: typeof import("../../../client/shell/toast.ts");
  opening: typeof import("../../../client/shell/opening.ts");
  agentContext: typeof import("../../../client/shell/agent-context.ts");
  alerts: typeof import("../../../client/shell/alerts.ts");
};
let cachedShellMods: ShellMods | null = null;
async function getShellMods(): Promise<ShellMods> {
  if (cachedShellMods) return cachedShellMods;
  const [shell, toast, opening, agentContext, alerts] = await Promise.all([
    import("../../../client/shell/shell.ts"),
    import("../../../client/shell/toast.ts"),
    import("../../../client/shell/opening.ts"),
    import("../../../client/shell/agent-context.ts"),
    import("../../../client/shell/alerts.ts"),
  ]);
  cachedShellMods = { shell, toast, opening, agentContext, alerts };
  return cachedShellMods;
}

const ShellUiCaseSchema = Schema.Struct({
  dark: Schema.Boolean,
  openOutcome: Schema.Literals(["ok", "missing", "refused"]),
  agentReady: Schema.Boolean,
  manyProblems: Schema.Boolean,
});
type ShellUiHistory = typeof ShellUiCaseSchema.Type;

defineOracle({
  id: "client.shell.core-opening-context-and-alerts",
  owns: [
    "client/shell/shell.ts",
    "client/shell/toast.ts",
    "client/shell/opening.ts",
    "client/shell/agent-context.ts",
    "client/shell/alerts.ts",
  ],
  law: {
    id: "client-shell-core-opening-context-and-alerts-safety",
    statement:
      "shell.ts computes BASE without trailing slash and wraps localStorage in private-mode-safe store; mountToast flashes and auto-hides while resetting prior timers; awaitHello announces slow (3s) and stuck (60s + Reload) waits, renders 404 missing vs refused errors, clears timers and hides #welcome on hello; agent-context formats editorContext (selection vs line with truncation), messageContext (capped at 8 pageReports), and feedbackContext (recorded keyPressed steps + viewport/scheme/problems); mountAlerts renders none/line/card views without taking focus, gates Fix/Fix-all on ergaAgentPanel readiness (raising and auto-clearing agent:off), paints row/ring progress in place, forwards actions to shell.page.act or hears, and tracks notes height.",
    authority:
      "client/shell/shell.ts, client/shell/toast.ts, client/shell/opening.ts, client/shell/agent-context.ts, client/shell/alerts.ts",
  },
  arbitrary: Arbitrary.schema(ShellUiCaseSchema),
  histories: {
    fixedSeeds: [5001, 5002],
    runs: 8,
    fixed: [
      {
        name: "shell-ok-dark-agent-ready-many",
        enters: ["sh:store-toast-open", "sh:agent-context", "sh:alerts"],
        history: { dark: true, openOutcome: "ok", agentReady: true, manyProblems: true },
      },
      {
        name: "shell-missing-light-agent-off",
        enters: ["sh:store-toast-open", "sh:agent-context", "sh:alerts"],
        history: { dark: false, openOutcome: "missing", agentReady: false, manyProblems: false },
      },
      {
        name: "shell-refused-dark-agent-off",
        enters: ["sh:store-toast-open", "sh:agent-context", "sh:alerts"],
        history: { dark: true, openOutcome: "refused", agentReady: false, manyProblems: true },
      },
    ],
  },
  states: ["sh:store-toast-open", "sh:agent-context", "sh:alerts"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: ShellUiHistory, observe) => {
        const failed = await withShellUiLock(async () => {
          const bad: string[] = [];
          const check = (name: string, cond: boolean) => {
            if (!cond) bad.push(name);
            return cond;
          };
          let throwStorage = false;
          const backing = new Map<string, string>();
          const env = mountEnv({
            pathname: "/d/doc-1/",
            matchMedia: (q) => ({ matches: q == "(prefers-color-scheme: dark)" && h.dark }),
            localStorage: {
              length: 0,
              clear() {
                backing.clear();
              },
              key: () => null,
              getItem: (k: string) => {
                if (throwStorage) throw new Error("private mode");
                return backing.get(k) ?? null;
              },
              setItem: (k: string, v: string) => {
                if (throwStorage) throw new Error("private mode");
                backing.set(k, v);
              },
              removeItem: (k: string) => {
                backing.delete(k);
              },
            },
          });
          try {
            const mods = await getShellMods();

            // 1. shell.ts (BASE from <meta name="erga-base"> and location.pathname fallback, $, store) + toast.ts (mountToast)
            const shellModPath = "../../../client/shell/shell.ts";
            const decoyMeta = env.doc.createElement("title");
            env.head.append(decoyMeta);
            const shellFromLoc = (await import(`${shellModPath}?loc=1`)) as typeof import("../../../client/shell/shell.ts");
            const meta = env.doc.createElement("meta");
            meta.setAttribute("name", "erga-base");
            meta.setAttribute("content", "/d/from-meta///");
            env.head.append(meta);
            const shellFromMeta = (await import(`${shellModPath}?meta=1`)) as typeof import("../../../client/shell/shell.ts");
            meta.remove();
            decoyMeta.remove();

            const toastEl = env.doc.createElement("div");
            toastEl.id = "toast";
            const welcomeEl = env.doc.createElement("div");
            welcomeEl.id = "welcome";
            welcomeEl.hidden = true;
            const alertsEl = env.doc.createElement("div");
            alertsEl.id = "alerts";
            alertsEl.rect = { top: 600, left: 20, right: 420, bottom: 750, width: 400, height: 150 };
            env.body.append(toastEl, welcomeEl, alertsEl);

            const storeNormalOk =
              shellFromLoc.BASE == "/d/doc-1" &&
              shellFromMeta.BASE == "/d/from-meta" &&
              !mods.shell.BASE.endsWith("/") &&
              (mods.shell.$("toast") as unknown) == toastEl &&
              mods.shell.store.set("k1", JSON.stringify({ a: 1 })) === true &&
              mods.shell.store.get("k1") == '{"a":1}' &&
              (mods.shell.store.json("k1") as { a: number })?.a == 1 &&
              (mods.shell.store.set("bad", "{broken"), mods.shell.store.json("bad") === null);
            throwStorage = true;
            const storePrivateOk =
              mods.shell.store.get("k1") === null && mods.shell.store.set("k2", "v") === false && mods.shell.store.json("k1") === null;
            throwStorage = false;

            const toast = mods.toast.mountToast();
            toast.flash("Saved", 1000);
            const shown1 = toastEl.textContent == "Saved" && toastEl.classList.contains("show");
            await env.clock.advance(600);
            toast.flash("Zoom 125%", 1000); // resets timer!
            await env.clock.advance(600);
            const stillShownAfterReset = toastEl.textContent == "Zoom 125%" && toastEl.classList.contains("show");
            await env.clock.advance(500);
            const hiddenAfterExpire = !toastEl.classList.contains("show");

            // 2. opening.ts (awaitHello: slow 3s, stuck 60s + Reload, ok / missing / refused)
            let shellReadyCalls = 0;
            env.win.ergaShell = {
              ready: () => {
                shellReadyCalls++;
              },
            };
            let resolveHello!: (v: Hello) => void;
            let rejectHello!: (e: Error) => void;
            const helloPromise = new Promise<Hello>((res, rej) => {
              resolveHello = res;
              rejectHello = rej;
            });
            let checkedMissing = false;
            const openingPromise = mods.opening.awaitHello(helloPromise, async () => {
              checkedMissing = true;
              return h.openOutcome == "missing";
            });
            await env.clock.advance(3_000);
            const slowShown =
              !welcomeEl.hidden &&
              welcomeEl.classList.contains("blocking") &&
              welcomeEl.innerHTML.includes("The document is still opening.") &&
              welcomeEl.innerHTML.includes("The server is slow to answer") &&
              welcomeEl.querySelector("#open-reload") == null &&
              shellReadyCalls >= 1;
            await env.clock.advance(57_000);
            const stuckShown =
              welcomeEl.innerHTML.includes("hasn't answered for a minute") && welcomeEl.querySelector("#open-reload") != null;
            welcomeEl.querySelector("#open-reload")!.click();
            const reloadWorked = env.reloadCalls.length == 1;
            if (h.openOutcome == "ok") resolveHello({ docId: "doc-1" } as unknown as Hello);
            else rejectHello(new Error("socket closed"));
            const openRes = await openingPromise;
            const openFinalOk =
              h.openOutcome == "ok"
                ? openRes != null &&
                  !checkedMissing &&
                  welcomeEl.hidden &&
                  !welcomeEl.classList.contains("blocking") &&
                  welcomeEl.textContent == ""
                : h.openOutcome == "missing"
                  ? openRes === null &&
                    checkedMissing &&
                    welcomeEl.innerHTML.includes("Nothing to edit here.") &&
                    welcomeEl.innerHTML.includes("/documents")
                  : openRes === null &&
                    checkedMissing &&
                    welcomeEl.innerHTML.includes("refused the connection") &&
                    welcomeEl.querySelector("#open-reload") != null;
            const storeToastOpenOk =
              check("storeNormalOk", storeNormalOk) &&
              check("storePrivateOk", storePrivateOk) &&
              check("shown1", shown1) &&
              check("stillShownAfterReset", stillShownAfterReset) &&
              check("hiddenAfterExpire", hiddenAfterExpire) &&
              check("slowShown", slowShown) &&
              check("stuckShown", stuckShown) &&
              check("reloadWorked", reloadWorked) &&
              check("openFinalOk", openFinalOk);
            if (storeToastOpenOk) observe("reach", "sh:store-toast-open");

            // 3. agent-context.ts (editorContext, messageContext, keyPressed, feedbackContext)
            const frameEl = env.doc.createElement("iframe");
            frameEl.clientWidth = 800;
            frameEl.clientHeight = 600;
            const notesHeights: number[] = [];
            const pageActs: Array<{ key: string; action: string; row?: string }> = [];
            let pageActHandles = false;
            let currentSaid: string[] = h.manyProblems ? Array.from({ length: 10 }, (_, i) => `Problem #${i + 1}`) : [];
            const fakeShell = {
              pagePath: "guide/intro.html",
              addressOf: (p: string | null) => `/ada/doc/${p ?? "index.html"}?edit`,
              frame: frameEl as unknown as HTMLIFrameElement,
              latestContext: null as Shell["latestContext"],
              alerts: { said: () => currentSaid },
              page: {
                setNotes: (px: number) => notesHeights.push(px),
                act: (key: string, action: string, row?: string) => {
                  pageActs.push({ key, action, row });
                  return pageActHandles;
                },
              },
            } as unknown as Shell;

            const ctxNone = mods.agentContext.editorContext(fakeShell);
            frameEl.clientWidth = 800;
            frameEl.clientHeight = 0;
            const ctxZeroH = mods.agentContext.editorContext(fakeShell);
            frameEl.clientHeight = 600;
            // Exact boundary lengths (4000 / 400 -> no truncation; 4001 / 401 -> truncated) + wrong-path fallback!
            fakeShell.latestContext = {
              path: "other.html",
              context: {
                line: 99,
                endLine: 99,
                lineText: "wrong",
                selected: "wrong",
                near: { html: "<p>wrong</p>", htmlFrom: 99, line: 99, column: 99 },
              },
            };
            const fbFallback = mods.agentContext.feedbackContext(fakeShell);
            fakeShell.latestContext = {
              path: "guide/intro.html",
              context: {
                line: 4,
                endLine: 6,
                lineText: "L".repeat(400),
                selected: "S".repeat(4000),
                near: { html: "<p>near</p>", htmlFrom: 2, line: 4, column: 3 },
              },
            };
            const ctxSelExact = mods.agentContext.editorContext(fakeShell);
            fakeShell.latestContext = {
              path: "guide/intro.html",
              context: {
                line: 4,
                endLine: 6,
                lineText: "L".repeat(450),
                selected: "S".repeat(4050),
                near: { html: "<p>near</p>", htmlFrom: 2, line: 4, column: 3 },
              },
            };
            const ctxSel = mods.agentContext.editorContext(fakeShell);
            fakeShell.latestContext = {
              path: "guide/intro.html",
              context: {
                line: 7,
                endLine: 7,
                lineText: "L".repeat(400),
                near: { html: "<p>line7</p>", htmlFrom: 5, line: 7, column: 2 },
              },
            };
            const ctxCaretExact = mods.agentContext.editorContext(fakeShell);
            fakeShell.latestContext = {
              path: "guide/intro.html",
              context: {
                line: 7,
                endLine: 7,
                lineText: "L".repeat(450),
                near: { html: "<p>line7</p>", htmlFrom: 5, line: 7, column: 2 },
              },
            };
            const ctxCaret = mods.agentContext.editorContext(fakeShell);
            currentSaid = Array.from({ length: 8 }, (_, i) => `P${i + 1}`);
            const msgCtx8 = mods.agentContext.messageContext(fakeShell);
            currentSaid = h.manyProblems ? Array.from({ length: 10 }, (_, i) => `Problem #${i + 1}`) : [];
            const msgCtx = mods.agentContext.messageContext(fakeShell);
            mods.agentContext.keyPressed({ key: "Enter", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false });
            const fbCtx = mods.agentContext.feedbackContext(fakeShell);
            const expectedScheme = h.dark ? "dark" : "light";
            const contextOk =
              check("ctxNone-page", ctxNone.includes("guide/intro.html open (/ada/doc/guide/intro.html)")) &&
              check("ctxNone-view", ctxNone.includes(`800×600 CSS pixels, in ${expectedScheme} mode`)) &&
              check("ctxZeroH", !ctxZeroH.includes("CSS pixels") && ctxZeroH.includes(`in ${expectedScheme} mode`)) &&
              check("ctxNone-line1", ctxNone.includes("line 1 of guide/intro.html:")) &&
              check("fbFallback", fbFallback.line == 1 && fbFallback.html == "" && fbFallback.htmlFrom == 1 && fbFallback.column == 1) &&
              check("ctxSelExact", ctxSelExact.includes("S".repeat(4000)) && !ctxSelExact.includes("[...]")) &&
              check("ctxSel-lines", ctxSel.includes("selected lines 4-6")) &&
              check("ctxSel-trunc", ctxSel.includes("\n[...]")) &&
              check("ctxCaretExact", ctxCaretExact.includes("L".repeat(400)) && !ctxCaretExact.includes("[...]")) &&
              check("ctxCaret-line", ctxCaret.includes("caret is on line 7")) &&
              check("ctxCaret-trunc", ctxCaret.includes("[...]")) &&
              check("msgCtx8", msgCtx8.includes("8 problems") && !msgCtx8.includes("the first 8 are here")) &&
              check(
                "msgCtx",
                h.manyProblems
                  ? msgCtx.includes("10 problems") &&
                      msgCtx.includes("the first 8 are here") &&
                      msgCtx.includes("Problem #8") &&
                      !msgCtx.includes("Problem #9")
                  : msgCtx == ctxCaret
              ) &&
              check(
                "fbCtx",
                fbCtx.page == "/ada/doc/guide/intro.html" &&
                  fbCtx.file == "guide/intro.html" &&
                  fbCtx.line == 7 &&
                  fbCtx.view == `800×600 CSS pixels, ${expectedScheme} mode` &&
                  fbCtx.keys.includes("Enter") &&
                  fbCtx.problems.length == currentSaid.length
              );
            if (contextOk) observe("reach", "sh:agent-context");

            // 4. alerts.ts (mountAlerts: card/line/none views, row states, fix/fix-all with agent ready vs missing vs off, paint(), hears vs page.act, mousedown, close/loaded/left)
            const askedAgent: Array<{ kind: string; body: string }> = [];
            env.win.ergaAgentPanel = h.agentReady
              ? {
                  off: null,
                  ask: (kind: string, body: string) => askedAgent.push({ kind, body }),
                }
              : undefined;
            const alerts = mods.alerts.mountAlerts(fakeShell);
            fakeShell.alerts = alerts;

            // Mousedown inside alerts prevents default so editor keeps focus!
            const mdEv = alertsEl.dispatch("mousedown");
            const mdPrevented = mdEv.defaultPrevented;

            // Progress alert with running(p=0.25), running(p=null -> unknown), done(p=1), and error(why + no bar) rows!
            const heard: Array<{ action: string; row?: string }> = [];
            alerts.raise(
              {
                key: "up:1",
                kind: "progress",
                source: "upload",
                title: "Uploading 4 files",
                rows: [
                  {
                    id: "a.png",
                    title: "a.png",
                    state: "running",
                    p: 0.25,
                    detail: "25%",
                    by: { name: "Ada", agent: false },
                    actions: [{ id: "cancel", label: "×" }],
                  },
                  { id: "u.png", title: "u.png", state: "running", detail: "working" },
                  { id: "d.png", title: "d.png", state: "done", detail: "done" },
                ],
              },
              (action, row) => heard.push({ action, row })
            );
            await env.clock.advance(1100);
            const lineViewOk =
              alertsEl.dataset.view == "line" &&
              alertsEl.querySelector("button.alerts-pill") != null &&
              alerts.close() === false &&
              (notesHeights.at(-1) ?? 0) == Math.round(768 - 600 - 12);

            // Click pill -> opens card; verify initial row markup (name, detail, bar, unknown class, done --p=1, cancel aria-label)
            alertsEl.querySelector("button.alerts-pill")!.click();
            const cardOpened =
              alertsEl.dataset.view == "card" &&
              alertsEl.querySelector("section.alerts-card")?.getAttribute("role") == "region" &&
              alertsEl.querySelector('.alert-row[data-row="a.png"] .name')?.textContent == "a.png" &&
              alertsEl.querySelector('.alert-row[data-row="a.png"] .detail')?.textContent == "by Ada · 25%" &&
              alertsEl.querySelector('.alert-row[data-row="a.png"] .alert-bar')?.style["--p"] == "0.25" &&
              !alertsEl.querySelector('.alert-row[data-row="a.png"] .alert-bar')?.classList.contains("unknown") &&
              alertsEl.querySelector('.alert-row[data-row="u.png"] .alert-bar')?.classList.contains("unknown") === true &&
              alertsEl.querySelector('.alert-row[data-row="u.png"] .alert-bar')?.style["--p"] == "0" &&
              alertsEl.querySelector('.alert-row[data-row="d.png"] .alert-bar')?.style["--p"] == "1";
            const cancelBtn = alertsEl.querySelector('.alert-row[data-row="a.png"] [data-action="cancel"]')!;
            const cancelAriaOk =
              cancelBtn.getAttribute("aria-label") == "Cancel" &&
              cancelBtn.classList.contains("alert-row-action") &&
              !cancelBtn.classList.contains("primary");
            // Paint in-place updates row --p, detail, AND alert ring --p without full redraw!
            alerts.row("up:1", {
              id: "a.png",
              title: "a.png",
              state: "running",
              p: 0.75,
              detail: "75%",
              by: { name: "Ada", agent: false },
              actions: [{ id: "cancel", label: "×" }],
            });
            const paintedOk =
              alertsEl.querySelector('.alert-row[data-row="a.png"] .alert-bar')?.style["--p"] == "0.75" &&
              alertsEl.querySelector('.alert-row[data-row="a.png"] .detail')?.textContent == "by Ada · 75%" &&
              alertsEl.querySelector('.alert[data-key="up:1"] .alert-mark.progress')?.style["--p"] != "0";

            cancelBtn.click();
            const rowActionHeard = heard.some((x) => x.action == "cancel" && x.row == "a.png");

            // Error row renders .why with reason, empty .detail, no .alert-bar!
            alerts.row("up:1", {
              id: "e.png",
              title: "e.png",
              state: "error",
              detail: "Too large",
              actions: [{ id: "retry", label: "Retry" }],
            });
            const errRowEl = alertsEl.querySelector('.alert-row[data-row="e.png"]');
            const errRowOk =
              errRowEl != null &&
              errRowEl.querySelector(".detail")?.textContent == "" &&
              errRowEl.querySelector(".why")?.textContent == "Too large" &&
              errRowEl.querySelector(".alert-bar") == null &&
              errRowEl.querySelector('[data-action="retry"]')?.getAttribute("aria-label") == null;

            // Close card via close button (.alerts-close) -> clears card; end progress alert -> done pill with role="status"!
            alerts.end("up:1", "1 file uploaded");
            alertsEl.querySelector("button.alerts-close")?.click();
            // Raise fresh progress alert past QUIET_MS & end while closed to inspect done pill
            alerts.raise({ key: "up:2", kind: "progress", source: "upload", title: "Uploading" });
            await env.clock.advance(1100);
            alerts.end("up:2", "1 file uploaded");
            const donePillOk =
              alertsEl.dataset.view == "line" && alertsEl.querySelector("div.alerts-pill")?.getAttribute("role") == "status";

            alerts.fromPage({
              t: "raise",
              alert: {
                key: "err:1",
                kind: "error",
                source: "page",
                title: "Broken script",
                detail: "ReferenceError",
                fix: "Fix script",
                actions: [{ id: "retry", label: "Retry" }],
              },
            });
            alerts.fromPage({
              t: "raise",
              alert: {
                key: "err:1",
                kind: "error",
                source: "page",
                title: "Broken script",
                detail: "ReferenceError",
                fix: "Fix script",
                actions: [{ id: "retry", label: "Retry" }],
              },
            });
            alerts.fromPage({
              t: "raise",
              alert: { key: "err:2", kind: "error", source: "page", title: "Missing image", detail: "404", fix: "Fix image" },
            });
            const countShown =
              alertsEl.querySelector('.alert[data-key="err:1"] .alert-count')?.textContent == "×2" &&
              alertsEl.querySelector('.alert[data-key="err:1"] .alert-actions')?.classList.contains("under") === true &&
              alertsEl.querySelector(`.alert[data-key="err:1"] [data-action="${FIX}"]`)?.classList.contains("primary") === true &&
              alertsEl.querySelector('.alert[data-key="err:1"] [data-action="retry"]')?.classList.contains("primary") === false;
            const fixAllBtn = alertsEl.querySelector(".alerts-all")!;
            const fixAllDisabledMatch = (fixAllBtn.getAttribute("aria-disabled") == "true") === !h.agentReady;
            const singleFixBtn = alertsEl.querySelector(`.alert[data-key="err:1"] [data-action="${FIX}"]`)!;
            singleFixBtn.click();
            let fixFlowOk = false;
            if (h.agentReady) {
              // Single fix asked agent with FIX_REPORTED; now raise another and click Fix all -> FIX_ALL_REPORTED!
              alerts.fromPage({
                t: "raise",
                alert: { key: "err:3", kind: "error", source: "page", title: "Third err", detail: "oops", fix: "Fix third" },
              });
              alertsEl.querySelector(".alerts-all")!.click();
              fixFlowOk =
                askedAgent.length == 2 &&
                askedAgent[0]!.kind == FIX_REPORTED &&
                askedAgent[0]!.body.includes("Broken script") &&
                askedAgent[1]!.kind == FIX_ALL_REPORTED;
            } else {
              // Panel undefined -> raises agent:off ("Connecting to the agent…"); erga:agent-state while STILL off keeps agent:off; off=null clears it!
              const offEl = alertsEl.querySelector('.alert[data-key="agent:off"]');
              const offAlertRaised =
                offEl != null &&
                offEl.dataset.kind == "error" &&
                offEl.querySelector(".alert-title")?.textContent == "The agent can't be asked now" &&
                (offEl.querySelector(".alert-detail")?.textContent.includes("Connecting to the agent…") ?? false) &&
                askedAgent.length == 0;
              env.win.ergaAgentPanel = {
                off: "No API key configured",
                ask: (kind: string, body: string) => askedAgent.push({ kind, body }),
              };
              env.winEl.dispatch("erga:agent-state");
              const stillOffAfterState = alertsEl.querySelector('.alert[data-key="agent:off"]') != null;
              env.win.ergaAgentPanel = { off: null, ask: (kind: string, body: string) => askedAgent.push({ kind, body }) };
              env.winEl.dispatch("erga:agent-state");
              const offAlertCleared = alertsEl.querySelector('.alert[data-key="agent:off"]') == null;
              fixFlowOk = offAlertRaised && stillOffAfterState && offAlertCleared;
            }

            // Close card + said() + loaded() + left() + page.act interception (hears NOT called when page.act returns true!)
            pageActHandles = true;
            const p1Heard: string[] = [];
            alerts.raise(
              {
                key: "p:1",
                kind: "error",
                source: "page",
                title: "Page err",
                actions: [{ id: "go", label: "Go" }],
              },
              (action) => p1Heard.push(action)
            );
            const saidNonEmpty = alerts.said().some((s) => s.includes("Page err"));
            alertsEl.querySelector('.alert[data-key="p:1"] [data-action="go"]')!.click();
            const pageActIntercepted = pageActs.some((p) => p.key == "p:1" && p.action == "go") && p1Heard.length == 0;
            const closedCardOk = alerts.close() === true && alerts.close() === false;
            alerts.loaded();
            alerts.left();
            const ergaAlerts = (env.win as unknown as Window).ergaAlerts;
            const windowApiOk = typeof ergaAlerts?.raise == "function" && typeof ergaAlerts?.end == "function";
            const alertsOk =
              check("mdPrevented", mdPrevented) &&
              check("lineViewOk", lineViewOk) &&
              check("cardOpened", cardOpened) &&
              check("cancelAriaOk", cancelAriaOk) &&
              check("paintedOk", paintedOk) &&
              check("rowActionHeard", rowActionHeard) &&
              check("errRowOk", errRowOk) &&
              check("donePillOk", donePillOk) &&
              check("countShown", countShown) &&
              check("fixAllDisabledMatch", fixAllDisabledMatch) &&
              check("fixFlowOk", fixFlowOk) &&
              check("saidNonEmpty", saidNonEmpty) &&
              check("pageActIntercepted", pageActIntercepted) &&
              check("closedCardOk", closedCardOk) &&
              check("windowApiOk", windowApiOk) &&
              check("dismiss", DISMISS.length > 0);
            if (alertsOk) observe("reach", "sh:alerts");
            return bad;
          } finally {
            env.restore();
          }
        });
        observe("shellUi", { failed });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "shellUi")?.value;
    return differs("client-shell-core-opening-context-and-alerts-safety", "shellUi", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "alerts-fix-calls-agent-when-off-caught",
      law: "client-shell-core-opening-context-and-alerts-safety",
      history: "shell-missing-light-agent-off",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "shellUi" ? { ...o, value: { failed: ["fixFlowOk"] } } : o)),
    },
  ],
});
