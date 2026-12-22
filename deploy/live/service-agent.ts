// Live check for the embedded external agent-service pane (`bun erga live <host> --only service-agent`):
// Spins up a small local fake Quartermaster web API server on 127.0.0.1:0, temporarily points the test instance's
// sidebar agent settings to it as `ada` (always restored in `finally`), and verifies in a real browser:
//   1. Custom button logo (`agent_service_logo`) and custom display name (`agent_service_name`) render in the pane;
//   2. Sending a message streams live AG-UI/Quartermaster SSE deltas and reveals the Stop button (`#agent-stop`);
//   3. Closing the tab mid-run does NOT cancel the run: the fake service completes the run in the background while zero
//      Erga tabs are open, and reopening the tab restores both the tool row and final reply from session history;
//   4. The header menu (`#agent-model-btn`) lists past runs (`listRuns`) and clicking Stop sends `{ kind: "abort" }`.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { BrowserContext, Page } from "playwright-core";
import type { LiveOk } from "./agents.ts";

const pass = (note = ""): LiveOk => ({ ok: true, note });
const fail = (note: string): LiveOk => ({ ok: false, note });

const LOGO_SVG =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#12a594"/><path d="M8 12.5 11 15.5 16.5 9" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>'
  );

interface FakeSession {
  id: string;
  threadRef: string;
  title: string;
  items: { seq: number; kind: string; text?: string; tool?: string; callId?: string; isError?: boolean; body?: Record<string, unknown> }[];
}

interface FakeRun {
  id: string;
  threadRef: string;
  status: "running" | "done" | "failed";
  events: unknown[];
  result: { status: string; reply?: string } | null;
  clients: Set<ServerResponse>;
}

/** Small local Quartermaster-compatible web API server for live and visual verification. */
export async function startFakeQuartermaster(allowedOrigin: string) {
  const sessions = new Map<string, FakeSession>();
  const runs = new Map<string, FakeRun>();
  const activeByThread = new Map<string, string>();
  const abortedRunIds: string[] = [];
  let runSeq = 0;
  let sessionSeq = 0;
  let pendingRelease: (() => void) | null = null;
  let startedResolve: (() => void) | null = null;
  const firstRunStarted = new Promise<void>((r) => (startedResolve = r));

  function cors(req: IncomingMessage, res: ServerResponse) {
    const origin = req.headers.origin;
    if (origin == allowedOrigin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.headers["access-control-request-private-network"] == "true") {
      res.setHeader("Access-Control-Allow-Private-Network", "true");
    }
  }

  function emit(run: FakeRun, ev: unknown) {
    run.events.push(ev);
    const frame = `data: ${JSON.stringify(ev)}\n\n`;
    for (const c of run.clients) {
      try {
        c.write(frame);
      } catch {
        run.clients.delete(c);
      }
    }
  }

  function finishRun(run: FakeRun, reply: string, toolPath = "index.html") {
    if (run.status != "running") return;
    const sess = sessions.get(run.threadRef)!;
    const callId = `call-${run.id}`;
    const nextSeq = () => sess.items.length + 1;
    sess.items.push(
      { seq: nextSeq(), kind: "ToolCall", callId, tool: "erga__read", body: { args: { op: "read", path: toolPath } } },
      { seq: nextSeq(), kind: "ToolResult", callId, isError: false },
      { seq: nextSeq(), kind: "AgentMessage", text: reply }
    );
    emit(run, { type: "TOOL_CALL_START", toolCallId: callId, toolCallName: "erga__read", args: { op: "read", path: toolPath } });
    emit(run, { type: "TOOL_CALL_RESULT", toolCallId: callId, content: "ok", isError: false });
    emit(run, { type: "CUSTOM", name: "run", value: { status: "done", result: { status: "done", reply } } });
    emit(run, { type: "RUN_FINISHED", runId: run.id });
    run.status = "done";
    run.result = { status: "done", reply };
    if (activeByThread.get(run.threadRef) == run.id) activeByThread.delete(run.threadRef);
    for (const c of run.clients) c.end();
    run.clients.clear();
  }

  const readJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    } catch {
      return {};
    }
  };

  const server = createServer(async (req, res) => {
    cors(req, res);
    if (req.method == "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    };

    if (req.method == "GET" && url.pathname == "/me") return json(200, { user: "ada", displayName: "Ada" });
    if (req.method == "GET" && url.pathname == "/api/sessions") {
      return json(200, {
        sessions: [...sessions.values()].reverse().map((s) => ({ id: s.id, threadRef: s.threadRef, title: s.title })),
      });
    }
    if (req.method == "GET" && url.pathname == "/api/sessions/row") {
      const ref = url.searchParams.get("threadRef") ?? "";
      const s = sessions.get(ref);
      return s ? json(200, { session: { id: s.id, threadRef: s.threadRef, title: s.title } }) : json(404, { error: "not found" });
    }
    const approvalsMatch = /^\/api\/sessions\/([^/]+)\/approvals$/.exec(url.pathname);
    if (req.method == "GET" && approvalsMatch) return json(200, { approvals: [] });
    const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
    if (req.method == "GET" && sessionMatch) {
      const id = decodeURIComponent(sessionMatch[1]);
      const s = [...sessions.values()].find((x) => x.id == id);
      return s
        ? json(200, { session: { id: s.id, threadRef: s.threadRef, title: s.title }, items: s.items })
        : json(404, { error: "not found" });
    }
    if (req.method == "GET" && url.pathname == "/api/runs/active") {
      const ref = url.searchParams.get("threadRef") ?? "";
      return json(200, { runId: activeByThread.get(ref) ?? null });
    }
    if (req.method == "POST" && url.pathname == "/api/turn") {
      const body = await readJson(req);
      const threadRef = String(body.threadRef ?? "");
      const text = String(body.text ?? "");
      let s = sessions.get(threadRef);
      if (!s) {
        s = { id: `sess-${++sessionSeq}`, threadRef, title: text.slice(0, 48) || "Live check", items: [] };
        sessions.set(threadRef, s);
      }
      s.items.push({ seq: s.items.length + 1, kind: "UserMessage", text });
      const id = `run-${++runSeq}`;
      const run: FakeRun = { id, threadRef, status: "running", events: [], result: null, clients: new Set() };
      runs.set(id, run);
      activeByThread.set(threadRef, id);
      emit(run, { type: "RUN_STARTED", runId: id });
      emit(run, { type: "CUSTOM", name: "delta", value: { offset: 0, delta: "Starting background run… " } });
      if (runSeq == 1) {
        startedResolve?.();
        void new Promise<void>((r) => (pendingRelease = r)).then(() => {
          finishRun(run, "Starting background run… Completed after tab closed.");
        });
      }
      return json(200, { status: "queued", runId: id });
    }
    const eventsMatch = /^\/api\/runs\/([^/]+)\/events$/.exec(url.pathname);
    if (req.method == "GET" && eventsMatch) {
      const run = runs.get(decodeURIComponent(eventsMatch[1]));
      if (!run) return json(404, { error: "no run" });
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      for (const ev of run.events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
      if (run.status != "running") {
        res.end();
        return;
      }
      run.clients.add(res);
      req.on("close", () => run.clients.delete(res));
      return;
    }
    const signalMatch = /^\/api\/runs\/([^/]+)\/signal$/.exec(url.pathname);
    if (req.method == "POST" && signalMatch) {
      const id = decodeURIComponent(signalMatch[1]);
      const body = await readJson(req);
      const run = runs.get(id);
      if (body.kind == "abort" && run) {
        abortedRunIds.push(id);
        run.status = "done";
        run.result = { status: "done", reply: "" };
        if (activeByThread.get(run.threadRef) == id) activeByThread.delete(run.threadRef);
        emit(run, { type: "RUN_FINISHED", runId: id });
        for (const c of run.clients) c.end();
        run.clients.clear();
      }
      return json(200, { ok: true });
    }
    const runMatch = /^\/api\/runs\/([^/]+)$/.exec(url.pathname);
    if (req.method == "GET" && runMatch) {
      const run = runs.get(decodeURIComponent(runMatch[1]));
      return run ? json(200, { status: run.status, result: run.result }) : json(404, { error: "no run" });
    }
    return json(404, { error: "not found" });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    logo: LOGO_SVG,
    abortedRunIds,
    firstRunStarted,
    releaseFirstRun: () => pendingRelease?.(),
    close: () =>
      new Promise<void>((resolve) => {
        for (const r of runs.values()) for (const c of r.clients) c.end();
        server.close(() => resolve());
      }),
  };
}

export interface ServiceSettingRow {
  key: string;
  value: unknown;
  default: unknown;
  source?: string;
  locked?: boolean;
}

const KEYS = ["embedded_agent", "agent_service_url", "agent_service_name", "agent_service_logo"] as const;

/** Extracts the embedded-agent settings from the unwrapped `settings` tool response and builds restore payloads. */
export function serviceSettingsFrom(listed: { settings?: readonly ServiceSettingRow[] } | null | undefined) {
  const rows = listed?.settings ?? [];
  const saved = new Map<string, ServiceSettingRow>();
  for (const k of KEYS) {
    const r = rows.find((x) => x.key == k);
    if (r) saved.set(k, r);
  }
  return saved;
}

/** `set_setting` arguments to restore `key` back to its prior `prev` state. */
export function restoreSettingArgs(key: string, prev: ServiceSettingRow | undefined): Record<string, unknown> {
  return !prev || prev.source == "default" || prev.value === prev.default ? { key, reset: true } : { key, value: prev.value };
}

/** Reloads after 6 s, 12 s and 18 s: past the 10 s that another isolate answers from settings it read before. */
export const BRAND_RELOADS = 3;

/**
 * Waits until `ready`, reloading the page every 6 s, BRAND_RELOADS times: the reloads it took, or null. Trap: one
 * reload at 6 s is not enough (2026-12-10 08:39Z and 14:21Z): an isolate that read the settings just before the change
 * answers the old ones for 10 s, and a page reads GET /api/agent only when it loads.
 */
export async function reloadUntil(
  ready: () => Promise<boolean>,
  reload: () => Promise<void>,
  until: <T>(ready: () => T | Promise<T>, ms?: number) => Promise<T | null>
): Promise<number | null> {
  for (let reloads = 0; ; reloads++) {
    if (await until(ready, 6_000)) return reloads;
    if (reloads == BRAND_RELOADS) return null;
    await reload();
  }
}

export async function checkServiceAgent(o: {
  origin: string;
  context: BrowserContext;
  adminPage: Page;
  tool: <T = Record<string, unknown>>(name: string, args: Record<string, unknown>) => Promise<T>;
  until: <T>(ready: () => T | Promise<T>, ms?: number) => Promise<T | null>;
}): Promise<LiveOk> {
  const listed = await o.tool<{ settings?: ServiceSettingRow[] }>("settings", {}).catch(() => null);
  const saved = serviceSettingsFrom(listed);
  if ([...saved.values()].some((s) => s.locked)) {
    return { ok: null, note: "embedded agent settings are deploy-locked on this instance" };
  }
  if (!saved.has("embedded_agent")) {
    return { ok: null, note: "this server release does not have embedded_agent settings yet" };
  }

  if (saved.get("embedded_agent")!.value != "builtin") {
    return { ok: null, note: "this instance has a connected agent: a change of it would end the access that people gave it" };
  }

  const fake = await startFakeQuartermaster(o.origin);
  const changed: string[] = [];
  const set = async (key: string, value: unknown) => {
    if (!changed.includes(key)) changed.push(key);
    await o.tool("set_setting", { key, value });
  };

  let tab: Page | null = null;
  try {
    await Promise.all([
      set("agent_service_url", fake.url),
      set("agent_service_name", "Fake Quartermaster"),
      set("agent_service_logo", fake.logo),
    ]);
    await set("embedded_agent", "quartermaster");

    // 1. Open /documents, verify custom logo, custom name, and live SSE streaming.
    // On multi-isolate deploys (Cloudflare Workers), another isolate answers GET /api/agent from the settings it read
    // up to 10 s before (server/directory/settings.ts REMEMBER_MS): reloadUntil reloads until that window has passed.
    const fakeLog: string[] = [];
    // Chromium 142+ gates https:// -> http://127.0.0.1 requests behind the Local Network Access permission.
    await o.context.grantPermissions?.(["local-network-access"], { origin: o.origin }).catch(() => null);
    tab = await o.context.newPage();
    tab.on("console", (m) => {
      if (m.type() == "error" || m.type() == "warning") fakeLog.push(`${m.type()}: ${m.text()}`);
    });
    tab.on("requestfailed", (req) => fakeLog.push(`reqfailed ${req.url()}: ${req.failure()?.errorText ?? ""}`));
    await tab.goto(`${o.origin}/documents`, { waitUntil: "domcontentloaded" });
    const shown = (p: Page) =>
      p.evaluate(() => ({
        logo: !!document.querySelector<HTMLImageElement>("#agent-fab img.agent-logo"),
        embedded: document.querySelector("#agent-menu .embedded .name")?.textContent,
        model: document.getElementById("agent-model")?.textContent?.trim() ?? "",
        send: document.getElementById("agent-send")?.title ?? "",
      }));
    const branded = (v: { logo: boolean; model: string; send: string }) =>
      v.logo && v.model.includes("Fake Quartermaster") && !v.send.includes("is disconnected");
    let brandReloads = 0;
    const waitForBrand = async (p: Page, first = false) => {
      const reloads = await reloadUntil(
        () => shown(p).then((v) => (first ? v.logo && v.embedded === "Fake Quartermaster" : branded(v))),
        () => p.reload().then(() => {}),
        o.until
      );
      brandReloads += reloads ?? 0;
      return reloads == null
        ? `the sidebar pane showed ${JSON.stringify(await shown(p).catch(() => null))} after ${BRAND_RELOADS} reloads (log: ${fakeLog.slice(-3).join(" | ")})`
        : null;
    };
    const unbranded = await waitForBrand(tab, true);
    if (unbranded) return fail(`custom service logo or display name did not render in the sidebar pane: ${unbranded}`);

    const openPane = async (p: Page) => {
      const isOpen = await p.evaluate(() => document.body.classList.contains("agent-open"));
      if (!isOpen) await p.locator("#agent-fab").click();
      await p.locator("#agent-input").waitFor({ state: "visible", timeout: 10_000 });
    };
    await openPane(tab);
    // A previous bridge check can leave its disconnected agent selected. Choose the service
    // as a person would, then require the reopened tab to remember the choice on its own.
    if (!branded(await shown(tab))) {
      await tab.locator("#agent-model-btn").click();
      await tab.locator("#agent-menu .embedded .pick").click();
    }

    const readyPlaceholder = await o.until(async () => {
      const ph = await tab!.locator("#agent-input").getAttribute("placeholder");
      return ph == "Ask Fake Quartermaster…" && branded(await shown(tab!)) ? ph : null;
    }, 6_000);
    if (!readyPlaceholder) {
      const ph = await tab.locator("#agent-input").getAttribute("placeholder");
      const hint =
        (await tab
          .locator("#agent-hint")
          .innerText()
          .catch(() => "")) ?? "";
      return fail(
        `unexpected pane: ${JSON.stringify(await shown(tab))}, placeholder: ${JSON.stringify(ph)} (hint: ${JSON.stringify(hint)}; log: ${fakeLog.slice(-4).join(" | ")})`
      );
    }

    await tab.locator("#agent-input").fill("Run background check");
    await tab.locator("#agent-send").click();
    await fake.firstRunStarted;

    const streamed = await o.until(async () => {
      const text =
        (await tab!
          .locator("#agent-log")
          .innerText()
          .catch(() => "")) ?? "";
      const stopVisible = !(await tab!
        .locator("#agent-stop")
        .isHidden()
        .catch(() => true));
      return text.includes("Starting background run…") && stopVisible ? true : null;
    }, 10_000);
    if (!streamed) return fail("live SSE delta or Stop button did not appear while run was active");

    // 2. Close the tab while the run is executing, finish the run on the service, then reopen in a fresh tab.
    await tab.close();
    tab = null;
    fake.releaseFirstRun();

    tab = await o.context.newPage();
    await tab.goto(`${o.origin}/documents`, { waitUntil: "domcontentloaded" });
    const reopened = await waitForBrand(tab);
    if (reopened) return fail(`reopened tab did not load external agent service pane: ${reopened}`);
    await openPane(tab);
    const restored = await o.until(async () => {
      const text =
        (await tab!
          .locator("#agent-log")
          .innerText()
          .catch(() => "")) ?? "";
      return text.includes("Completed after tab closed.") ? text : null;
    }, 15_000);
    if (!restored) return fail("reopening tab did not restore background run reply from service history");

    // 3. Header menu lists past runs (`listRuns`).
    await tab.locator("#agent-model-btn").click();
    await tab.locator("#agent-menu .more .pick").click();
    const menuText = await o.until(async () => {
      const t =
        (await tab!
          .locator("#agent-menu")
          .innerText()
          .catch(() => "")) ?? "";
      return t.includes("Recent conversations") && t.includes("Run background check") ? t : null;
    }, 5_000);
    if (!menuText) return fail("header menu did not list past runs from the service");
    await tab.keyboard.press("Escape");

    await tab.keyboard.press("Escape");
    // 4. Start a second run and cancel it via the Stop button.
    await tab.locator("#agent-input").fill("Cancel this run");
    await tab.locator("#agent-send").click();
    const stopShown = await o.until(
      async () =>
        !(await tab!
          .locator("#agent-stop")
          .isHidden()
          .catch(() => true))
          ? true
          : null,
      10_000
    );
    if (!stopShown) return fail("Stop button did not show for second run");
    await tab.locator("#agent-stop").click();
    const aborted = await o.until(() => (fake.abortedRunIds.length > 0 ? true : null), 10_000);
    if (!aborted) return fail("clicking Stop did not send abort signal to service");

    return pass(
      `custom logo/name (after ${brandReloads} reload${brandReloads == 1 ? "" : "s"}), SSE streaming, background run survived tab close, past runs listed, Stop aborted run`
    );
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  } finally {
    const unique = [...new Set(changed)];
    if (unique.includes("embedded_agent"))
      await o.tool("set_setting", restoreSettingArgs("embedded_agent", saved.get("embedded_agent"))).catch(() => null);
    await Promise.all([
      tab?.close().catch(() => null),
      fake.close().catch(() => null),
      ...unique
        .filter((k) => k != "embedded_agent")
        .reverse()
        .map((k) => o.tool("set_setting", restoreSettingArgs(k, saved.get(k))).catch(() => null)),
    ]);
  }
}
