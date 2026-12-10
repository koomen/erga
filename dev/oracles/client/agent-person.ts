// Erga Oracle for Client Person Agent Panel (client/agent/person-agent.ts):
// Imported by dev/oracles/client/client-agent.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { draftScope } from "../../../client/common/agent-panel.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { el, flush, makeStubGlobals, mountEnv, withDomLock } from "./admin-dom-harness.ts";

let personAgentImportSeq = 0;
async function loadPersonAgent() {
  // person-agent.ts calls restoredFor("agent") on bare client/live/restore.ts, which sets the process-level memo;
  // flag it so client-machines.oracle.test.ts isolates its own restore.ts import when run in the same process.
  (globalThis as Record<string, unknown>).__ergaRestoreMemoUsed = true;
  const n = personAgentImportSeq++;
  // Import bare path on run 0 so Bun LCOV maps exact SF:client/agent/person-agent.ts
  if (n == 0) return await import("../../../client/agent/person-agent.ts");
  return await import(`../../../client/agent/person-agent.ts?pa=${n}`);
}

const jsonResp = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const PersonAgentCaseSchema = Schema.Struct({
  mode: Schema.Literals(["embedded-doc", "embedded-off-nokey", "embedded-disconnected", "service-qm"]),
  postFail: Schema.Boolean,
  panelOpen: Schema.Boolean,
});
type PersonAgentHistory = typeof PersonAgentCaseSchema.Type;

class FakeEventSource {
  static CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readyState = 1;
  closed = false;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(
    readonly url: string,
    readonly opts?: { withCredentials?: boolean }
  ) {
    FakeEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }
}

defineOracle({
  id: "client.agent.person-agent",
  owns: ["client/agent/person-agent.ts"],
  law: {
    id: "client-agent-person-agent-safety",
    statement:
      "person-agent.ts mounts the panel layout, voice, attachments, picker, turn-summary, and liveSocket scoped to ?doc= when meta erga-doc is set; loads /api/agent and /api/agent/conversation, sends messages with page context and optional feedbackContext via POST /api/agent (showing failed bubble on error), streams WS model/log/agent events (raising ergaAlerts on closed-panel errors, dispatching erga:agent-turn-end and erga:agent-tool), renders off/API-key hint links (#settings and #connect) and disconnected/reconnected banners, wires document undo/redo and refuse-to-uploads alerts, switches to external Quartermaster service mode with signIn link and stop button while stopping the embedded socket, coalesces drafts to localStorage, saves drawn panel state on pagehide, registers live reload holds, exposes window.ergaAgentPanel, and opens #settings/#feedback/#shortcuts dialogs respecting feedbackOn().",
    authority: "client/agent/person-agent.ts",
  },
  arbitrary: Arbitrary.schema(PersonAgentCaseSchema),
  histories: {
    fixedSeeds: [5405, 5406],
    runs: 6,
    fixed: [
      {
        name: "pa-embedded-doc-open-ok",
        enters: ["pa:mount", "pa:embedded-flow", "pa:undo-and-dialogs"],
        history: { mode: "embedded-doc", postFail: false, panelOpen: true },
      },
      {
        name: "pa-embedded-doc-closed-post-fail",
        enters: ["pa:mount", "pa:embedded-flow", "pa:undo-and-dialogs"],
        history: { mode: "embedded-doc", postFail: true, panelOpen: false },
      },
      {
        name: "pa-embedded-off-nokey",
        enters: ["pa:mount", "pa:off-and-disconnected"],
        history: { mode: "embedded-off-nokey", postFail: false, panelOpen: true },
      },
      {
        name: "pa-embedded-disconnected-banner",
        enters: ["pa:mount", "pa:off-and-disconnected"],
        history: { mode: "embedded-disconnected", postFail: false, panelOpen: true },
      },
      {
        name: "pa-service-qm-mode",
        enters: ["pa:mount", "pa:service-mode"],
        history: { mode: "service-qm", postFail: false, panelOpen: true },
      },
    ],
  },
  states: ["pa:mount", "pa:embedded-flow", "pa:undo-and-dialogs", "pa:off-and-disconnected", "pa:service-mode"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: PersonAgentHistory, observe) => {
        const failed = await withDomLock(async () => {
          const bad: string[] = [];
          const check = (name: string, cond: boolean) => {
            if (!cond) bad.push(name);
            return cond;
          };

          FakeEventSource.instances = [];
          const reqs: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
          const alertsRaised: Array<{ key: string; title: string; onAction?: (id: string) => void }> = [];
          const alertsEnded: string[] = [];
          const uploadCalls: Array<{ dir: string; names: string[] }> = [];
          const agentShownCalls: Array<{ open: boolean }> = [];
          let connectEvents = 0;
          let turnEndEvents = 0;
          let toolEvents = 0;
          let undoCount = 2;
          let redoCount = 1;
          let qmSignedIn = false;
          let dynamicServiceMode = false;

          const isDoc = h.mode == "embedded-doc";
          const env = mountEnv({
            pathname: isDoc ? "/d/doc-1/" : "/",
            fetch: async (url, init) => {
              const method = init?.method ?? "GET";
              const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
              reqs.push({ url, method, body });

              // External Quartermaster endpoints
              if (url.startsWith("https://qm.example.com/")) {
                if (url.endsWith("/me")) {
                  return qmSignedIn ? jsonResp({ user: "alice" }) : jsonResp({ error: "Sign in", loginUrl: "/auth/login" }, 401);
                }
                if (url.endsWith("/api/sessions")) return jsonResp({ sessions: [] });
                if (url.includes("/api/sessions/row")) return jsonResp({ session: null });
                if (url.includes("/api/runs/active")) return jsonResp({ runId: null });
                if (url.endsWith("/api/turn")) return jsonResp({ status: "queued", runId: "qm-run-1" });
                if (url.includes("/cancel")) return jsonResp({ ok: true });
                return jsonResp({ ok: true });
              }

              if (url.startsWith("/api/agent/conversation")) {
                if (method == "DELETE") return jsonResp({ ok: true });
                return jsonResp({ items: [{ kind: "user", text: "prior" }], busy: false, undoable: 0 });
              }
              if (url.startsWith("/api/agent/model")) {
                return jsonResp({
                  ok: true,
                  enabled: true,
                  model: "Claude",
                  choice: "claude",
                  thread: "embedded",
                  models: [{ id: "claude", label: "Claude", group: "embedded" }],
                });
              }
              if (url.startsWith("/api/agent/approve") || url.startsWith("/api/agent/deny")) {
                return jsonResp({ ok: true });
              }
              if (url.startsWith("/api/agent") && method == "POST") {
                if (h.postFail) return jsonResp({ ok: false, reason: "Model overloaded" }, 400);
                return jsonResp({ ok: true });
              }
              if (url.startsWith("/api/agent")) {
                if (h.mode == "service-qm" || dynamicServiceMode) {
                  return jsonResp({
                    enabled: true,
                    service: { kind: "quartermaster", url: "https://qm.example.com", name: "QM" },
                  });
                }
                if (h.mode == "embedded-off-nokey") {
                  return jsonResp({ enabled: false, reason: "Add an API key in Settings" });
                }
                if (h.mode == "embedded-disconnected") {
                  return jsonResp({
                    enabled: true,
                    choice: "local:laptop",
                    model: "Laptop Agent",
                    disconnected: true,
                    thread: "local:laptop",
                    models: [{ id: "local:laptop", label: "Laptop Agent", group: "local", disconnected: true }],
                  });
                }
                return jsonResp({
                  enabled: true,
                  choice: "claude",
                  model: "Claude",
                  thread: "embedded",
                  models: [
                    { id: "claude", label: "Claude", group: "embedded" },
                    { id: "local:mac", label: "Mac", group: "local" },
                  ],
                });
              }
              if (url.startsWith("/host/doc-1/api/undo-turn")) {
                undoCount = 0;
                return jsonResp({ undone: 2 });
              }
              if (url.startsWith("/host/doc-1/api/turn-diff")) {
                return jsonResp({ diff: "+hello" });
              }
              if (url.startsWith("/host/doc-1/api/undo") && method == "POST") {
                undoCount = Math.max(0, undoCount - 1);
                redoCount++;
                return jsonResp({ ok: true });
              }
              if (url.startsWith("/host/doc-1/api/redo") && method == "POST") {
                redoCount = Math.max(0, redoCount - 1);
                undoCount++;
                return jsonResp({ ok: true });
              }
              if (url.startsWith("/host/doc-1/api/undo")) {
                return jsonResp({ count: undoCount, redo: redoCount, turn: { changes: 2, files: ["index.html"], version: "v1" } });
              }
              return jsonResp({ ok: true, result: { apiKeys: [], tokens: [], documents: [] } });
            },
          });

          const extra = makeStubGlobals(["EventSource", "Node", "ShadowRoot"]);
          extra.set("EventSource", FakeEventSource);
          extra.set("Node", el("div").constructor);
          extra.set("ShadowRoot", class FakeShadowRoot {});

          // Build exact panel DOM expected by person-agent.ts
          if (isDoc) {
            env.head.append(
              el("meta", { attrs: { name: "erga-doc", content: "doc-1" } }),
              el("meta", { attrs: { name: "erga-base", content: "/host/doc-1" } }),
              el("meta", { attrs: { name: "erga-address", content: "/my-doc" } }),
              el("meta", { attrs: { name: "erga-page", content: "index.html" } }),
              el("meta", { attrs: { name: "erga-account", content: JSON.stringify({ feedback: true, feedbackContext: true }) } })
            );
            env.body.classList.add("erga-editing");
          }
          env.body.classList.toggle("agent-open", h.panelOpen);

          const agentHead = el("div", { className: "agent-head" }, [el("div", { id: "agent-model" })]);
          const input = el("textarea", { id: "agent-input" });
          const field = el("div", { id: "agent-field" }, [input]);
          const sendBtn = el("button", { id: "agent-send", type: "submit" });
          const stopBtn = el("button", { id: "agent-stop", type: "button", hidden: true });
          const form = el("form", { id: "agent-form" }, [field, sendBtn, stopBtn]);
          const card = el("div", { className: "agent-card" }, [
            agentHead,
            el("div", { id: "agent-banner", hidden: true }),
            el("div", { id: "agent-log" }),
            el("button", { id: "agent-jump", type: "button", hidden: true }),
            el("div", { id: "agent-turn" }),
            el("div", { id: "agent-hint", hidden: true }),
            form,
            el("button", { id: "agent-reset", type: "button" }),
            el("button", { id: "agent-undo", type: "button" }),
            el("button", { id: "agent-redo", type: "button" }),
          ]);
          const fab = el("button", { id: "agent-fab", type: "button" });
          const aside = el("aside", { id: "agent", data: { person: "alice" } }, [card, fab]);
          const crumbs = el("nav", { className: "erga-crumbs" }, [el("span", { text: "Spec" })]);
          env.body.append(crumbs, aside);

          const liveHolds: Array<() => string | null> = [];
          const liveKeeps = new Map<string, () => unknown>();
          env.win.ergaLive = {
            connection() {},
            signedOut() {},
            hold: (fn: () => string | null) => liveHolds.push(fn),
            keep: (k: string, fn: () => unknown) => liveKeeps.set(k, fn),
          };
          env.win.ergaAlerts = {
            raise: (a: { key: string; title: string }, onAction?: (id: string) => void) =>
              alertsRaised.push({ key: a.key, title: a.title, onAction }),
            end: (key: string) => alertsEnded.push(key),
          };
          env.win.ergaUploads = {
            addIn: (dir: string, files: File[]) => {
              uploadCalls.push({ dir, names: files.map((f) => f.name) });
              return files.map((f) => `${dir}/${f.name}`);
            },
          };
          env.win.ergaAgent = {
            open: () => env.body.classList.contains("agent-open"),
            show: (open: boolean) => {
              agentShownCalls.push({ open });
              env.body.classList.toggle("agent-open", open);
            },
          };
          env.win.ergaPage = {
            agentContext: () => "Selected: title",
            feedbackContext: () => ({ doc: "doc-1", line: 4 }),
          };

          env.winEl.addEventListener("erga:connect-agent", () => connectEvents++);
          env.winEl.addEventListener("erga:agent-turn-end", () => turnEndEvents++);
          env.winEl.addEventListener("erga:agent-tool", () => toolEvents++);

          try {
            await loadPersonAgent();
            // Advance timer so idle() triggers begin() -> liveSocket starts -> onopen triggers load()!
            await env.clock.advance(50);
            env.ws()?.onopen?.();
            await flush(50);

            const panelApi = env.win.ergaAgentPanel as {
              ask(t: string, c: string | null): void;
              readonly off: string | null;
              readonly busy: boolean;
              files: { add(f: File[]): Promise<void> };
            };
            const mountedOk = !!panelApi && !!env.win.ergaLayout && liveHolds.length == 1 && liveKeeps.has("agent");
            if (check("mountedOk", mountedOk)) observe("reach", "pa:mount");

            if (h.mode == "embedded-off-nokey") {
              const hintEl = env.body.querySelector("#agent-hint")!;
              const noKeyEl = hintEl.querySelector(".agent-no-key");
              hintEl.querySelector(".agent-connect-link")?.click();
              const offOk = !!panelApi.off && noKeyEl != null && connectEvents == 1 && input.placeholder == "The agent is off";
              if (check("offOk", offOk)) observe("reach", "pa:off-and-disconnected");
              return bad;
            }

            if (h.mode == "embedded-disconnected") {
              const bannerEl = env.body.querySelector("#agent-banner")!;
              const discOk =
                bannerEl.hidden === false &&
                bannerEl.classList.contains("disconnected") &&
                bannerEl.querySelector(".b-title")!.textContent.includes("Disconnected from Laptop Agent") &&
                fab.classList.contains("disconnected");
              // Dismiss banner, then reconnect via WS model message -> reconnected banner clears after 3000ms!
              bannerEl.querySelector(".b-close")!.click();
              const dismissedOk = bannerEl.hidden === true;
              env.ws()?.onmessage?.({
                data: JSON.stringify({
                  type: "model",
                  enabled: true,
                  choice: "local:laptop",
                  model: "Laptop Agent",
                  disconnected: false,
                  thread: "local:laptop",
                }),
              });
              await flush(20);
              const reconnectedShown = bannerEl.hidden === false && bannerEl.classList.contains("reconnected");
              await env.clock.advance(3100);
              const reconnectedCleared = bannerEl.hidden === true;
              if (
                check("discOk", discOk) &&
                check("dismissedOk", dismissedOk) &&
                check("reconnectedShown", reconnectedShown) &&
                check("reconnectedCleared", reconnectedCleared)
              ) {
                observe("reach", "pa:off-and-disconnected");
              }
              return bad;
            }

            if (h.mode == "service-qm") {
              const hintEl = env.body.querySelector("#agent-hint")!;
              const signInLink = hintEl.querySelector("a");
              const signInShownOk =
                signInLink != null && signInLink.href == "https://qm.example.com/auth/login" && signInLink.rel == "noopener noreferrer";
              // Sign in and focus window -> reloads service panel!
              qmSignedIn = true;
              env.winEl.dispatch("focus");
              await flush(50);
              const connectedOk = panelApi.off === null && input.placeholder == "Ask QM…";
              // Send prompt in service mode -> POST /api/turn -> stopBtn becomes visible & cancel calls /cancel!
              input.value = "Help me";
              form.dispatch("submit");
              await flush(40);
              const stopShown = stopBtn.hidden === false;
              stopBtn.click();
              await flush(20);
              const cancelledOk = reqs.some((r) => r.url.includes("/api/runs/qm-run-1/signal") && r.body?.kind == "abort");
              env.body.querySelector("#agent-reset")!.click();
              if (
                check("signInShownOk", signInShownOk) &&
                check("connectedOk", connectedOk) &&
                check("stopShown", stopShown) &&
                check("cancelledOk", cancelledOk)
              ) {
                observe("reach", "pa:service-mode");
              }
              return bad;
            }

            // Embedded document mode: full end-to-end flow!
            const loadedWithDocOk = reqs.some((r) => r.url == "/api/agent?doc=doc-1");

            // Type draft & submit via Enter key -> POST /api/agent?doc=doc-1 with context + feedbackContext!
            input.value = "Fix header";
            input.dispatch("input");
            input.dispatch("keydown", { key: "Enter" });
            await flush(40);
            const postReq = reqs.find((r) => r.url == "/api/agent?doc=doc-1" && r.method == "POST");
            const postPayloadOk =
              postReq != null &&
              postReq.body?.text == "Fix header" &&
              String(postReq.body?.context ?? "").includes("Selected: title") &&
              (postReq.body?.page as Record<string, unknown> | undefined)?.doc == "doc-1";
            const postOutcomeOk = h.postFail
              ? env.body.querySelector("#agent-log .msg-user.failed") != null
              : env.body.querySelector("#agent-log .msg-user.pending") != null;

            // Incoming WS events: busy true -> tool done -> error (alert when closed!) -> busy false (turn-end event!)
            env.ws()?.onmessage?.({ data: JSON.stringify({ type: "agent", thread: "embedded", ev: { t: "busy", busy: true } }) });
            env.ws()?.onmessage?.({
              data: JSON.stringify({
                type: "agent",
                thread: "embedded",
                ev: { t: "tool", id: "t1", name: "edit", path: "index.html", status: "done" },
              }),
            });
            env.ws()?.onmessage?.({
              data: JSON.stringify({ type: "agent", thread: "embedded", ev: { t: "error", text: "Stopped early" } }),
            });
            env.ws()?.onmessage?.({ data: JSON.stringify({ type: "agent", thread: "embedded", ev: { t: "busy", busy: false } }) });
            await flush(30);
            const wsEventsOk =
              toolEvents >= 1 &&
              turnEndEvents >= 1 &&
              (h.panelOpen ? !alertsRaised.some((a) => a.key == "agent:turn") : alertsRaised.some((a) => a.key == "agent:turn"));

            // erga:agent-shown clears agent:turn alert and refreshes undo!
            env.winEl.dispatch("erga:agent-shown", { detail: { focus: true } });
            await flush(20);
            const shownClearedAlert = alertsEnded.includes("agent:turn");

            // Refuse disallowed file attachment -> raises alert; clicking "add" uploads into document files & inserts path into input!
            await panelApi.files.add([new File(["%PDF"], "slides.pdf", { type: "application/pdf" })]);
            const attachAlert = alertsRaised.find((a) => a.key == "attach:slides.pdf");
            attachAlert?.onAction?.("add");
            const refuseUploadOk =
              attachAlert != null &&
              uploadCalls.some((u) => u.dir == "files" && u.names.includes("slides.pdf")) &&
              input.value.includes("files/slides.pdf");

            // Reset conversation -> DELETE /api/agent/conversation?doc=doc-1
            env.body.querySelector("#agent-reset")!.click();
            await flush(20);
            const resetOk = reqs.some((r) => r.url == "/api/agent/conversation?doc=doc-1" && r.method == "DELETE");

            if (
              check("loadedWithDocOk", loadedWithDocOk) &&
              check("postPayloadOk", postPayloadOk) &&
              check("postOutcomeOk", postOutcomeOk) &&
              check("wsEventsOk", wsEventsOk) &&
              check("shownClearedAlert", shownClearedAlert) &&
              check("refuseUploadOk", refuseUploadOk) &&
              check("resetOk", resetOk)
            ) {
              observe("reach", "pa:embedded-flow");
            }

            // Undo & Redo buttons + turn-summary + window.ergaAgentPanel.ask + WS model transitions (off/nokey, disconnected, log) + dynamic service transition!
            const undoBtn = env.body.querySelector("#agent-undo")!;
            const redoBtn = env.body.querySelector("#agent-redo")!;
            undoBtn.click();
            await flush(30);
            redoBtn.click();
            await flush(30);
            const undoRedoOk =
              undoBtn.hidden === false &&
              undoBtn.getAttribute("aria-disabled") == "false" &&
              reqs.some((r) => r.url == "/host/doc-1/api/undo" && r.method == "POST") &&
              reqs.some((r) => r.url == "/host/doc-1/api/redo" && r.method == "POST");

            panelApi.ask("Fix lint", "custom ctx");
            await flush(20);
            const panelAskOk = agentShownCalls.some((c) => c.open === true);

            // WS type:"log" swaps transcript; WS type:"model" transitions through off-nokey -> disconnected -> reconnected -> restored!
            env.ws()?.onmessage?.({
              data: JSON.stringify({
                type: "log",
                thread: "embedded",
                log: { items: [{ kind: "assistant", text: "Synced" }], busy: false, undoable: 0 },
              }),
            });
            env.ws()?.onmessage?.({
              data: JSON.stringify({ type: "model", enabled: false, reason: "Add an API key" }),
            });
            const wsNoKeyOk = env.body.querySelector("#agent-hint .agent-no-key") != null && panelApi.off != null;
            env.ws()?.onmessage?.({
              data: JSON.stringify({
                type: "model",
                enabled: true,
                choice: "local:mac",
                model: "Mac",
                disconnected: true,
                thread: "local:mac",
                models: [{ id: "local:mac", label: "Mac", group: "local", disconnected: true }],
              }),
            });
            const wsDiscBannerOk = env.body.querySelector("#agent-banner.disconnected") != null;
            env.ws()?.onmessage?.({
              data: JSON.stringify({
                type: "model",
                enabled: true,
                choice: "claude",
                model: "Claude",
                disconnected: false,
                thread: "embedded",
                models: [{ id: "claude", label: "Claude", group: "embedded" }],
              }),
            });
            // Switch dynamically into Quartermaster service mode via erga:agent-keys fresh reload, then back to embedded!
            dynamicServiceMode = true;
            env.winEl.dispatch("erga:agent-keys");
            await flush(50);
            const dynServiceEntered = env.body.querySelector("#agent-hint a")?.href == "https://qm.example.com/auth/login";
            dynamicServiceMode = false;
            env.winEl.dispatch("erga:agent-keys");
            await flush(50);
            const keysReloadOk = reqs.some((r) => r.url.includes("?fresh")) && dynServiceEntered && wsNoKeyOk && wsDiscBannerOk;

            // Draft storage sync + pagehide persists drawn snapshot into sessionStorage!
            env.winEl.dispatch("storage", {
              storageArea: localStorage,
              key: `${draftScope("doc-1", "alice")}embedded`,
              newValue: "Synced draft",
            });
            const draftSyncOk = input.value == "Synced draft";
            env.winEl.dispatch("pagehide");
            const savedPanelOk = sessionStorage.getItem("erga:agent-panel") != null;

            if (
              check("undoRedoOk", undoRedoOk) &&
              check("panelAskOk", panelAskOk) &&
              check("keysReloadOk", keysReloadOk) &&
              check("draftSyncOk", draftSyncOk) &&
              check("savedPanelOk", savedPanelOk)
            ) {
              observe("reach", "pa:undo-and-dialogs");
            }
            return bad;
          } finally {
            env.winEl.dispatch("pagehide");
            await flush(30);
            env.restore();
            extra.restore();
          }
        });
        observe("pa", { failed });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "pa")?.value;
    return differs("client-agent-person-agent-safety", "pa", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "closed-panel-error-alert-missing-caught",
      law: "client-agent-person-agent-safety",
      history: "pa-embedded-doc-closed-post-fail",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "pa" ? { ...o, value: { failed: ["wsEventsOk"] } } : o)),
    },
  ],
});
