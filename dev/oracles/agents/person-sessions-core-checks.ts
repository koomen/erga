// Targeted behavioral checks for PersonAgents embedded sessions, settings cache, tools, approvals, wake, and clear.
import { Redacted } from "effect";
import { ChatTables, STALE_MS } from "../../../agents/chat-store.ts";
import type { AgentConfig } from "../../../agents/models.ts";
import { dailyLimit, docOf, PersonAgents } from "../../../agents/person/sessions.ts";
import type { FromBridge } from "../../../contracts/bridge/protocol.ts";
import type { BlobStore } from "../../../document/store/blobs.ts";
import type { Directory } from "../../../server/directory/index.ts";
import type { Platform } from "../../../server/platform.ts";
import { objectSql } from "../../../tests/helpers/memory-sql.ts";
import type { FixedHistory } from "../index.ts";
import { anthropicSse } from "./run-deep-checks.ts";

export type CoreSessionsCase =
  | "role-prompt"
  | "daily-limit-docof-attachment"
  | "settings-cache-errors-and-ttl"
  | "embedded-tools-admin-here-page-turndone"
  | "embedded-prompt-dedup-blobs-context-modelchanged"
  | "embedded-control-approval-wake-conversation-clear";

export interface MockPlatformOpts {
  cfg?: AgentConfig | { missing: string } | (() => Promise<AgentConfig | { missing: string }>);
  dailyMax?: number | null;
  serverTokens?: number;
  isAdmin?: boolean | ((login: string) => boolean);
  feedback?: boolean;
  feedbackContext?: boolean;
  openRole?: "owner" | "editor" | "viewer" | null;
  onActivityAdd?: (login: string, usage: Record<string, number>) => void | Promise<void>;
  onDocsFetch?: (req: Request) => Response | Promise<Response>;
  onFeedbackAdd?: (who: Record<string, unknown>, data: Record<string, unknown>) => void;
  onDeleteDoc?: (who: Record<string, unknown>, id: string) => void;
}

export function makeCorePlatform(opts: MockPlatformOpts = {}): Platform {
  const defaultCfg: AgentConfig = {
    own: {},
    server: { anthropic: Redacted.make("sk-ant") },
    mode: "server",
    off: [],
    model: "script",
    effort: "medium",
  };
  return {
    secret: "test-secret",
    signIn: { mode: "gate" },
    deploy: { deployer: null },
    agentSettings: async () => (typeof opts.cfg === "function" ? opts.cfg() : (opts.cfg ?? defaultCfg)),
    docs: {
      fetch: async (_doc: unknown, req: Request) =>
        opts.onDocsFetch ? opts.onDocsFetch(req) : new Response(JSON.stringify({ ok: true }), { status: 200 }),
      delete: async (doc: { id: string }) => {
        opts.onDeleteDoc?.({}, doc.id);
        return true;
      },
    },
    directory: {
      route: async (id: string) => ({ id, owner: "ada" }),
      openAs: async (_who: unknown, _kind: string, id: string) =>
        opts.openRole === null ? null : { doc: { id, owner: "ada", slug: "notes" }, role: opts.openRole ?? "owner" },
      remove: async () => {},
      feedback: {
        add: async (who: Record<string, unknown>, data: Record<string, unknown>) => {
          opts.onFeedbackAdd?.(who, data);
          return "fb-1";
        },
      },
      users: {
        isAdmin: async (login: string) => (typeof opts.isAdmin === "function" ? opts.isAdmin(login) : (opts.isAdmin ?? false)),
        actsAsAdmin: async (who: { login: string; admin?: boolean }) =>
          !!who.admin && (typeof opts.isAdmin === "function" ? opts.isAdmin(who.login) : (opts.isAdmin ?? false)),
      },
      config: {
        get: async (k: string) => {
          if (k === "agent_daily_tokens") return opts.dailyMax === undefined ? null : opts.dailyMax;
          if (k === "feedback") return opts.feedback ?? false;
          if (k === "feedback_context") return opts.feedbackContext ?? false;
          return null;
        },
      },
      activity: {
        serverTokens: async () => opts.serverTokens ?? 0,
        add: async (login: string, usage: Record<string, number>) => {
          await opts.onActivityAdd?.(login, usage);
        },
      },
      deploys: { hasDeployer: async () => false },
    },
  } as unknown as Platform;
}

function makeBlobStore(): { store: BlobStore; saved: Map<string, Uint8Array> } {
  const saved = new Map<string, Uint8Array>();
  return {
    saved,
    store: {
      get: async (h) => {
        const b = saved.get(h);
        return b ? { body: b, size: b.byteLength } : null;
      },
      bytes: async (h) => saved.get(h) ?? null,
      head: async (h) => (saved.has(h) ? { size: saved.get(h)!.byteLength } : null),
      put: async (h, b) => {
        saved.set(h, b instanceof Uint8Array ? b : new Uint8Array(await new Response(b).arrayBuffer()));
      },
    },
  };
}

function check(cond: boolean, label: string): void {
  if (!cond) throw new Error(`assertion failed: ${label}`);
}

/** Subscribes a panel listener and returns a waiter for the next matching event. */
function makePanelWaiter(pa: PersonAgents, url: string, login: string) {
  const events: Record<string, unknown>[] = [];
  const waiters: Array<{ pred: (m: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void }> = [];
  const leave = pa.join(new Request(url, { headers: { "x-erga-login": login } }), (t) => {
    const m = JSON.parse(t) as Record<string, unknown>;
    events.push(m);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i]!.pred(m)) {
        const w = waiters.splice(i, 1)[0]!;
        w.resolve(m);
      }
    }
  });
  const next = (pred: (m: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("panel event wait timeout")), 500);
      timer.unref?.();
      waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  const nextIdle = () =>
    next((m) => m.type === "agent" && (m.ev as { t?: string; busy?: boolean })?.t === "busy" && !(m.ev as { busy?: boolean }).busy);
  return { events, next, nextIdle, leave };
}

export const PERSON_SESSIONS_CORE_CASES: readonly FixedHistory<CoreSessionsCase>[] = [
  { name: "role-prompt", history: "role-prompt" },
  { name: "daily-limit-docof-attachment", history: "daily-limit-docof-attachment" },
  { name: "settings-cache-errors-and-ttl", history: "settings-cache-errors-and-ttl" },
  { name: "embedded-tools-admin-here-page-turndone", history: "embedded-tools-admin-here-page-turndone" },
  { name: "embedded-prompt-dedup-blobs-context-modelchanged", history: "embedded-prompt-dedup-blobs-context-modelchanged" },
  { name: "embedded-control-approval-wake-conversation-clear", history: "embedded-control-approval-wake-conversation-clear" },
];

export async function runCoreSessionsCase(kind: CoreSessionsCase): Promise<boolean> {
  if (kind === "role-prompt") {
    let admin = false;
    let docHtml = '<!doctype html><script type="module" src="/erga/deck/slides.js"></script><section class="slide"></section>';
    const basePlatform = makeCorePlatform({
      cfg: { own: {}, server: { anthropic: Redacted.make("sk-test") }, mode: "server", off: [], model: "sonnet", effort: "medium" },
      isAdmin: () => admin,
    });
    const platform = {
      ...basePlatform,
      docs: {
        ...basePlatform.docs,
        snapshot: async () => ({ index: "index.html", files: { "index.html": new TextEncoder().encode(docHtml) } }),
      },
      directory: {
        ...basePlatform.directory,
        get: async (id: string) => ({ id, owner: "ada", slug: "deck", title: "Deck", starterTemplate: "slides" }),
      },
    } as unknown as Platform;
    const pa = new PersonAgents({ sql: objectSql(), platform });
    const panel = makePanelWaiter(pa, "https://erga.example/api/agent/events", "ada");
    const docPanel = makePanelWaiter(pa, "https://erga.example/api/agent/events?doc=doc-r", "ada");
    type Tool = { name: string; input_schema: { properties: { op: { enum: string[] } } } };
    const requests: { system: { text: string }[]; tools: Tool[] }[] = [];
    const net = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push((await (input instanceof Request ? input : new Request(input, init)).json()) as (typeof requests)[number]);
        return new Response(anthropicSse({ text: "ok" }), { headers: { "content-type": "text/event-stream" } });
      }) as typeof fetch;
      for (const role of [false, true, false]) {
        admin = role;
        const idle = panel.nextIdle();
        await pa.agentPrompt("ada", "https://erga.example", "hello", null, undefined, null);
        await idle;
        check(requests.length === 1, "one model request per turn");
        const { system, tools } = requests.pop()!;
        check(system.some((p) => p.text.includes("## Admin")) === role, "instructions reflect the current role");
        const settings = tools.find((t) => t.name === "settings");
        check(!!settings === role, "tools reflect the current role");
        if (settings) check(settings.input_schema.properties.op.enum.includes("deploy"), "promotion lists even a blocked deploy");
      }
      // Mid-session guides.refresh() after an admin role promotion must update systemPrompt without reverting promoted tools!
      admin = false;
      await (async () => {
        const i1 = docPanel.nextIdle();
        await pa.agentPrompt("ada", "https://erga.example", "start", null, undefined, "doc-r");
        await i1;
        const r1 = requests.pop()!;
        check(
          r1.system.some((p) => p.text.includes("# Template: Slides")) && !r1.tools.some((t) => t.name === "settings"),
          "initial doc thread"
        );
        admin = true;
        const i2 = docPanel.nextIdle();
        await pa.agentPrompt("ada", "https://erga.example", "promoted", null, undefined, "doc-r");
        await i2;
        const r2 = requests.pop()!;
        check(
          r2.tools.some((t) => t.name === "settings"),
          "promoted doc thread gets admin tools"
        );
        docHtml = "<!doctype html><canvas></canvas><script>window.ergaEditor?.register()</script>";
        const i3 = docPanel.nextIdle();
        await pa.agentPrompt("ada", "https://erga.example", "rewritten", null, undefined, "doc-r");
        await i3;
        const r3 = requests.pop()!;
        check(
          !r3.system.some((p) => p.text.includes("# Template: Slides")) &&
            !r3.system.some((p) => p.text.includes("# Erga text editor")) &&
            r3.tools.some((t) => t.name === "settings"),
          "mid-session index.html rewrite refreshes prompt without reverting promoted admin tools"
        );
      })();
    } finally {
      panel.leave();
      docPanel.leave();
      try {
        await pa.clearConversation("ada", null);
        await pa.clearConversation("ada", "doc-r");
      } finally {
        globalThis.fetch = net;
      }
    }
    return true;
  }
  if (kind === "daily-limit-docof-attachment") {
    const keysAsked: string[] = [];
    const makeDir = (most: number | null, used: number) =>
      ({
        config: {
          get: async (k: string) => {
            keysAsked.push(k);
            return k === "agent_daily_tokens" ? most : 1;
          },
        },
        activity: { serverTokens: async () => used },
      }) as unknown as Directory;
    check((await dailyLimit(makeDir(null, 5000), "ada", 100)) === null, "null limit returns null");
    check(keysAsked[0] === "agent_daily_tokens", "dailyLimit queries agent_daily_tokens");
    check((await dailyLimit(makeDir(10_000, 9_999), "ada", 100)) === null, "under limit returns null");
    const hit = await dailyLimit(makeDir(10_000, 10_000), "ada", 100);
    check(hit !== null && hit.includes("10,000"), "at limit returns formatted message");
    check(docOf(new URL("https://erga.example/api/agent?doc=abc-123")) === "abc-123", "valid doc");
    check(docOf(new URL("https://erga.example/api/agent?doc=BAD!")) === null, "invalid chars doc");
    check(docOf(new URL(`https://erga.example/api/agent?doc=${"a".repeat(64)}`)) === "a".repeat(64), "64 char doc ok");
    check(docOf(new URL(`https://erga.example/api/agent?doc=${"a".repeat(65)}`)) === null, "65 char doc null");
    check(docOf(new URL("https://erga.example/api/agent")) === null, "missing doc null");

    const pa = new PersonAgents({ sql: objectSql(), platform: makeCorePlatform() });
    const attLogin = pa.panelAttachment(
      new Request("https://erga.example/api/agent/events?doc=doc1", { headers: { "x-erga-login": "ada" } })
    );
    const attNoLogin = pa.panelAttachment(new Request("https://erga.example/api/agent/events"));
    check(attLogin.kind === "panel" && attLogin.login === "ada" && attLogin.scope === "thread:doc1:ada", "att with login");
    check(attNoLogin.login === "" && attNoLogin.doc === null && attNoLogin.scope === "you:", "att without x-erga-login defaults to empty");
    return true;
  }

  if (kind === "settings-cache-errors-and-ttl") {
    const sql = objectSql();
    let calls = 0;
    let mode: "ok-ant" | "ok-both" | "err-obj" | "err-str" | "missing" = "err-obj";
    const platform = makeCorePlatform({
      cfg: async () => {
        calls++;
        if (mode === "err-obj") throw new Error("boom-err");
        if (mode === "err-str") throw "raw-fail";
        if (mode === "missing") return { missing: "no keys" };
        return {
          own: {},
          server:
            mode === "ok-both"
              ? { anthropic: Redacted.make("sk-ant"), openai: Redacted.make("sk-oa") }
              : { anthropic: Redacted.make("sk-ant") },
          mode: "server",
          off: [],
          model: "script",
          effort: "medium",
        };
      },
    });
    const pa = new PersonAgents({ sql, platform });
    // Error instance message (not String(e) "Error: boom-err") and NOT cached (TTL=0)
    const stErr = await pa.agentState("ada", "doc1", "https://erga.example", "Ada");
    check(!stErr.enabled && stErr.reason === "the agent's settings couldn't be read (boom-err); try again in a moment", "Error message");
    mode = "err-str";
    // fresh=false (default): because error had TTL=0, this MUST re-fetch settings!
    const stStr = await pa.agentState("ada", "doc1", "https://erga.example", "Ada");
    check(!stStr.enabled && stStr.reason === "the agent's settings couldn't be read (raw-fail); try again in a moment", "non-Error string");
    check(calls === 2, "failed settings not cached");

    // Success IS cached when fresh=false (4-arg default)
    mode = "ok-ant";
    const st1 = await pa.agentState("ada", "doc1", "https://erga.example", "Ada");
    check(st1.enabled && calls === 3, "first ok fetches settings");
    const nAnt = st1.enabled ? st1.models.length : 0;
    // 4-arg agentState defaults fresh=false -> stays cached (calls still 3)
    await pa.agentState("ada", "doc1", "https://erga.example", "Ada");
    check(calls === 3, "agentState default fresh=false uses cache");

    // Reusing existing session updates cfg (configure) and origin when refreshed
    mode = "ok-both";
    const st2 = await pa.agentState("ada", "doc1", "https://origin2.example", "Ada", true);
    check(calls === 4 && st2.enabled && st2.models.length > nAnt, "existing session reconfigured with new models");

    // agentPrompt calls session(..., kept=false) so it refreshes settings instead of using cache
    mode = "ok-ant";
    const waiter = makePanelWaiter(pa, "https://erga.example/api/agent/events?doc=doc1", "ada");
    const idleP = waiter.nextIdle();
    const r = await pa.agentPrompt("ada", "https://origin3.example", '@script [{"text":"ok"}]', null, undefined, "doc1", "Ada");
    check(r.ok && calls === 5, "agentPrompt refreshes settings (kept=false default)");
    await idleP;
    waiter.leave();

    // Missing config reason propagated cleanly in panelState & agentPrompt
    mode = "missing";
    const stMiss = await pa.agentState("bob", null, "https://erga.example");
    check(!stMiss.enabled && stMiss.reason === "no keys", "missing reason");
    const rMiss = await pa.agentPrompt("bob", "https://erga.example", "hi", null, undefined, null);
    check(!rMiss.ok && rMiss.reason === "the agent is off: no keys", "prompt missing reason");
    return true;
  }

  if (kind === "embedded-tools-admin-here-page-turndone") {
    const sql = objectSql();
    const docsCalls: string[] = [];
    const feedbackCalls: Array<{ who: Record<string, unknown>; data: Record<string, unknown> }> = [];
    const usageCalls: Record<string, number>[] = [];
    let watchCount = 0;
    let useOwnKey = false;
    let failActivity = false;
    let admin = "ada";

    const platform = makeCorePlatform({
      cfg: async () => ({
        own: useOwnKey ? { anthropic: Redacted.make("sk-own") } : {},
        server: useOwnKey ? {} : { anthropic: Redacted.make("sk-srv") },
        mode: useOwnKey ? "own" : "server",
        off: [],
        model: "script",
        effort: "medium",
      }),
      isAdmin: (login) => login === admin,
      feedback: true,
      feedbackContext: true,
      onFeedbackAdd: (who, data) => feedbackCalls.push({ who, data }),
      onActivityAdd: async (_l, u) => {
        usageCalls.push(u);
        if (failActivity) throw new Error("activity-down");
      },
      onDocsFetch: (req) => {
        const u = new URL(req.url);
        docsCalls.push(`${req.method} ${u.pathname}`);
        if (u.pathname === "/api/files/index.md") return new Response("hello doc", { status: 200 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    const pa = new PersonAgents({ sql, platform, watch: () => watchCount++ });
    const chats = new ChatTables(sql);

    // 1. Admin user on doc1 with explicit name & page: calls `read` WITHOUT `document` (tests `here` + `toolsFor(as(), true)`)
    //    and `send_feedback` (tests `admin: true` + `s.page = page ?? null`), and `turnDone` runs ONLY after busy:false.
    const wAda = makePanelWaiter(pa, "https://erga.example/api/agent/events?doc=doc1", "ada");
    const sawToolDone = wAda.next(
      (m) =>
        m.type === "agent" && (m.ev as { t?: string; status?: string })?.t === "tool" && (m.ev as { status?: string }).status === "done"
    );
    const idle1 = wAda.nextIdle();
    const r1 = await pa.agentPrompt(
      "ada",
      "https://erga.example",
      '@script [{"tool":"read","args":{"op":"read","path":"index.md"}},{"tool":"documents","args":{"op":"send_feedback","text":"bug here"}},{"text":"done","tokens":12}]',
      null,
      undefined,
      "doc1",
      "Ada Lovelace",
      "m1",
      {
        page: "/d/doc1/view",
        file: "index.md",
        line: 1,
        column: 1,
        html: "<p>hi</p>",
        htmlFrom: 1,
        keys: "",
        view: "1200x800 light",
        problems: [],
      }
    );
    check(r1.ok, "prompt 1 ok");
    await sawToolDone;
    // During the turn (while busy), turn-done MUST NOT have fired yet!
    check(!docsCalls.some((c) => c.includes("/api/turn-done")), "turn-done must not fire before idle");
    await idle1;
    // Wait a microtask for void turnDone(as(), d) to dispatch
    await Promise.resolve();
    const turnDoneAfter1 = docsCalls.filter((c) => c.includes("/api/turn-done")).length;
    check(turnDoneAfter1 === 1, "turn-done fires once after idle for touched doc");
    check(
      docsCalls.some((c) => !c.includes("/api/turn-done")),
      "read tool omitted document via here + open=true"
    );
    check(feedbackCalls.length === 1, "send_feedback ran");
    check(feedbackCalls[0]!.who.admin === true, "admin caller has admin:true");
    check(feedbackCalls[0]!.data.page === "/d/doc1/view", "caller.page passed to send_feedback");
    check(chats.load("thread:doc1:ada")?.state.meta.name === "Ada Lovelace", "explicit name persisted in meta");
    check(
      usageCalls.some((u) => u["out:server"] === 12),
      "server key usage recorded"
    );
    const watchAfter1 = watchCount;
    check(watchAfter1 >= 1, `watch called for running=true, got ${watchAfter1}`);
    // A 1-step turn saves 3 times while running=true and once at idle with running=false -> watch delta MUST be exactly 3 (kills if (running) -> if (true))
    const wWatch = makePanelWaiter(pa, "https://erga.example/api/agent/events?doc=doc1", "ada");
    const idleWatch = wWatch.nextIdle();
    await pa.agentPrompt("ada", "https://erga.example", '@script [{"text":"watch-check"}]', null, undefined, "doc1");
    await idleWatch;
    wWatch.leave();
    check(watchCount - watchAfter1 === 3, `watch delta on 1-step turn should be 3, got ${watchCount - watchAfter1}`);

    // 2. Second turn on doc1 touching NO doc, with page omitted (resets s.page to null), own key + activity.add throwing:
    //    turn-done MUST NOT fire again (touched was cleared!).
    admin = "";
    useOwnKey = true;
    failActivity = true;
    const idle2 = wAda.nextIdle();
    await pa.agentPrompt(
      "ada",
      "https://erga.example",
      '@script [{"tool":"documents","args":{"op":"send_feedback","text":"no page"}},{"text":"ok2","tokens":7}]',
      null,
      undefined,
      "doc1",
      "Ada Lovelace",
      "m2"
    );
    await idle2;
    await Promise.resolve();
    check(docsCalls.filter((c) => c.includes("/api/turn-done")).length === 1, "touched cleared after first turn");
    check(
      feedbackCalls.length === 2 && feedbackCalls[1]!.data.context === null && feedbackCalls[1]!.data.page === null,
      "omitted page resets s.page to null"
    );
    check(
      usageCalls.some((u) => u["out:own"] === 7),
      "own key usage recorded under in:own/out:own"
    );
    wAda.leave();

    // 3. Non-admin user on doc=null omitting name: meta.name defaults to login, who.admin absent, caller.here absent
    useOwnKey = false;
    failActivity = false;
    const wBob = makePanelWaiter(pa, "https://erga.example/api/agent/events", "bob");
    const idleBob = wBob.nextIdle();
    await pa.agentPrompt(
      "bob",
      "https://erga.example",
      '@script [{"tool":"documents","args":{"op":"send_feedback","text":"from bob"}},{"text":"bob done"}]',
      null,
      undefined,
      null
    );
    await idleBob;
    check(chats.load("you:bob")?.state.meta.name === "bob", "missing name defaults to login");
    check(feedbackCalls.length === 3, "bob send_feedback ran");
    check(feedbackCalls[2]!.who.admin === undefined, "non-admin caller has no admin flag");
    check(feedbackCalls[2]!.data.page === null, "doc=null has no caller.here");
    admin = "bob";
    const next = wBob.nextIdle();
    await pa.agentPrompt(
      "bob",
      "https://erga.example",
      '@script [{"tool":"documents","args":{"op":"send_feedback","text":"again"}},{"text":"done"}]',
      null,
      undefined,
      null
    );
    await next;
    check(
      feedbackCalls[1]!.who.admin === undefined && feedbackCalls[3]!.who.admin === true,
      "warm turns follow both demotion and promotion"
    );
    const change = async () => {
      const idle = wBob.nextIdle();
      await pa.agentPrompt(
        "bob",
        "https://erga.example",
        '@script [{"tool":"people","args":{"action":"public","on":true}},{"text":"done"}]',
        null,
        undefined,
        null
      );
      await idle;
      return (await pa.conversation("bob", null)).items.filter((i) => i.kind === "tool" && i.status === "asking");
    };
    const pending = await change();
    check(
      pending.length === 1 && pending[0].kind === "tool" && pending[0].name === "set_access",
      "promotion adds the admin tool on the next turn"
    );
    if (pending[0]?.kind === "tool") await pa.agentControl("bob", null, "deny", pending[0].id);
    admin = "";
    check((await change()).length === 0, "demotion removes the admin tool before any card");
    wBob.leave();
    return true;
  }

  if (kind === "embedded-prompt-dedup-blobs-context-modelchanged") {
    const sql = objectSql();
    let cfg: AgentConfig = {
      own: {},
      server: { anthropic: Redacted.make("sk-ant"), openai: Redacted.make("sk-oa") },
      mode: "server",
      off: [],
      model: "sonnet",
      effort: "medium",
    };
    const { store: blobs, saved } = makeBlobStore();
    const pa = new PersonAgents({ sql, platform: makeCorePlatform({ cfg: async () => cfg }), blobs });
    const chats = new ChatTables(sql);

    // 1. modelChanged fires when embedded selected, suppressed when local bridge selected
    const wDoc = makePanelWaiter(pa, "https://erga.example/api/agent/events?doc=doc1", "ada");
    await pa.agentState("ada", "doc1", "https://erga.example", "Ada", true);
    // Remove anthropic key so configure() auto-switches model from sonnet -> openai model & triggers modelChanged()
    cfg = {
      own: {},
      server: { openai: Redacted.make("sk-oa") },
      mode: "server",
      off: [],
      model: "script",
      effort: "medium",
    };
    await pa.agentState("ada", "doc1", "https://erga.example", "Ada", true);
    check(
      wDoc.events.some((m) => m.type === "model" && m.enabled === true && m.thread === "embedded" && m.steer === true),
      "modelChanged emits embedded model event (still steerable) when not on local bridge"
    );

    // Now connect a local bridge on doc1 so isLocalSelected is true -> modelChanged & embedded agent events suppressed
    const bridgeEntry = {
      sockId: "sb-sup",
      info: { login: "ada", grantId: "g1", label: "Local", onlyDoc: null, origin: "https://erga.example" },
      send: () => {},
      close: () => {},
    };
    await pa.bridgeMessage(
      bridgeEntry,
      JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "Local", doc: "doc1" } satisfies FromBridge)
    );
    const beforeSup = wDoc.events.length;
    cfg = {
      own: {},
      server: { anthropic: Redacted.make("sk-ant") },
      mode: "server",
      off: [],
      model: "script",
      effort: "medium",
    };
    await pa.agentState("ada", "doc1", "https://erga.example", "Ada", true);
    check(
      !wDoc.events.slice(beforeSup).some((m) => m.type === "model" && m.thread === "embedded"),
      "modelChanged suppressed when local bridge is selected"
    );
    wDoc.leave();

    // Embedded agent events suppressed when local bridge becomes selected mid-turn (kills L279 if (!isLocalSelected) -> if (true))
    let releaseRead: (() => void) | null = null;
    let onEnteredRead!: () => void;
    let onTurnDoneSup!: () => void;
    const enteredReadP = new Promise<void>((r) => {
      onEnteredRead = r;
    });
    const turnDoneSupP = new Promise<void>((r) => {
      onTurnDoneSup = r;
    });
    const paSup = new PersonAgents({
      sql: objectSql(),
      platform: makeCorePlatform({
        onDocsFetch: async (req) => {
          if (new URL(req.url).pathname === "/api/turn-done") {
            onTurnDoneSup();
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          onEnteredRead();
          await new Promise<void>((r) => {
            releaseRead = r;
          });
          return new Response("ok", { status: 200 });
        },
      }),
    });
    const supEvents: Record<string, unknown>[] = [];
    const leaveSup = paSup.join(
      new Request("https://erga.example/api/agent/events?doc=doc1", { headers: { "x-erga-login": "ada" } }),
      (t) => supEvents.push(JSON.parse(t))
    );
    await paSup.agentPrompt(
      "ada",
      "https://erga.example",
      '@script [{"tool":"read","args":{"op":"read","path":"index.md"}},{"text":"hidden"}]',
      null,
      undefined,
      "doc1"
    );
    const withCap = <T>(p: Promise<T>, label: string): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`${label} timeout`)), 500);
        t.unref?.();
        p.then(
          (v) => {
            clearTimeout(t);
            resolve(v);
          },
          (e) => {
            clearTimeout(t);
            reject(e);
          }
        );
      });
    await withCap(enteredReadP, "enteredRead");
    await paSup.bridgeMessage(
      {
        sockId: "sb-mid",
        info: { login: "ada", grantId: "g1", label: "Mid", onlyDoc: null, origin: "https://erga.example" },
        send: () => {},
        close: () => {},
      },
      JSON.stringify({ type: "hello", id: "b-mid", agent: "claude", label: "Mid", doc: "doc1" } satisfies FromBridge)
    );
    const supStart = supEvents.length;
    const rel = releaseRead!;
    releaseRead = null;
    rel();
    await withCap(turnDoneSupP, "turnDoneSup");
    check(
      !supEvents.slice(supStart).some((m) => m.type === "agent" && m.thread === "embedded"),
      "embedded agent events suppressed while local bridge selected"
    );
    await paSup.agentControl("ada", "doc1", "model", "sonnet");
    check(
      (await paSup.conversation("ada", "doc1")).items.some((i) => i.kind === "assistant" && i.text === "hidden"),
      "embedded turn completed while local bridge selected"
    );
    leaveSup();

    // 2. Embedded prompt on omitted doc (doc ?? null -> you:ada): blobs (valid img, text file, invalid base64 img), context, dedup
    const wYou = makePanelWaiter(pa, "https://erga.example/api/agent/events", "ada");
    const idle1 = wYou.nextIdle();
    const r1 = await pa.agentPrompt(
      "ada",
      "https://erga.example",
      '@script [{"text":"reply-1"}]',
      "ctx-marker-123",
      [
        { kind: "image", name: "ok.png", mimeType: "image/png", data: "QUFB", size: 3 },
        { kind: "image", name: "bad.png", mimeType: "image/png", data: "A", size: 1 },
        { kind: "text", name: "a.txt", mimeType: "text/plain", data: "hello", size: 5 },
      ],
      undefined,
      "Ada",
      "e-1"
    );
    check(r1.ok, "embedded prompt with mixed attachments ok");
    await idle1;
    check(saved.size === 1, "only valid image stored in blob store");
    const stored1 = chats.load("you:ada");
    check(JSON.stringify(stored1?.messages ?? []).includes("ctx-marker-123"), "context passed to embedded prompt");

    // Dedup: same id "e-1" is no-op even with assistant item in log; new id "e-2" runs!
    const itemsBeforeDup = (await pa.conversation("ada", null)).items.length;
    const rDup = await pa.agentPrompt("ada", "https://erga.example", '@script [{"text":"dup"}]', null, undefined, null, "Ada", "e-1");
    check(rDup.ok && (await pa.conversation("ada", null)).items.length === itemsBeforeDup, "duplicate embedded id ignored");

    // Empty text WITH valid file attachment succeeds (kills !text.trim() || !files.length)
    const idle2 = wYou.nextIdle();
    const rFileOnly = await pa.agentPrompt(
      "ada",
      "https://erga.example",
      "   ",
      null,
      [{ kind: "text", name: "b.txt", mimeType: "text/plain", data: '@script [{"text":"from-file"}]', size: 10 }],
      null,
      "Ada",
      "e-2"
    );
    check(rFileOnly.ok, "empty text with attachment accepted");
    await idle2;
    check((await pa.conversation("ada", null)).items.length > itemsBeforeDup, "new id e-2 executed");
    wYou.leave();

    // 3. Without blobs dep: image attachment still succeeds without throwing
    const paNoBlobs = new PersonAgents({ sql: objectSql(), platform: makeCorePlatform() });
    const wNb = makePanelWaiter(paNoBlobs, "https://erga.example/api/agent/events", "ada");
    const idleNb = wNb.nextIdle();
    const rNb = await paNoBlobs.agentPrompt(
      "ada",
      "https://erga.example",
      '@script [{"text":"no-blobs"}]',
      null,
      [{ kind: "image", name: "a.png", mimeType: "image/png", data: "QUFB", size: 3 }],
      null
    );
    check(rNb.ok, "image attachment without blobs dep ok");
    await idleNb;
    wNb.leave();
    return true;
  }

  // embedded-control-approval-wake-conversation-clear
  const sql = objectSql();
  const deletedDocs: string[] = [];
  let missingCfg = false;
  const deps = {
    sql,
    platform: makeCorePlatform({
      cfg: async () =>
        missingCfg
          ? { missing: "off" }
          : {
              own: {},
              server: { anthropic: Redacted.make("sk-ant") },
              mode: "server",
              off: [],
              model: "script",
              effort: "medium",
            },
      onDeleteDoc: (_who, id) => deletedDocs.push(id),
    }),
  };
  let pa = new PersonAgents(deps);
  const chats = new ChatTables(sql);

  // 1. Unstarted embedded agentControl: reset clears ChatTables, approve/deny preserves ChatTables & returns ok:false
  chats.save("thread:doc9:bob", {
    messages: { from: 0, items: [{ role: "user", content: [{ type: "text", text: "saved" }] }] },
    log: { from: 0, items: [{ kind: "user", text: "saved" }] },
    state: { running: false, queued: [], calls: {}, model: null, bound: null, stable: 1, meta: {}, at: Date.now() },
  });
  // Cold conversation reads restoredLog from ChatTables
  const coldConv = await pa.conversation("bob", "doc9");
  check(coldConv.items.length === 1 && coldConv.items[0]!.kind === "user", "cold conversation restores stored log");
  const rUnstartedDeny = await pa.agentControl("bob", "doc9", "deny", "c1");
  check(!rUnstartedDeny.ok && rUnstartedDeny.reason === "the agent hasn't started", "unstarted deny fails with reason");
  check(chats.load("thread:doc9:bob") !== null, "unstarted deny does NOT clear ChatTables");
  const wBob9 = makePanelWaiter(pa, "https://erga.example/api/agent/events?doc=doc9", "bob");
  const rUnstartedReset = await pa.agentControl("bob", "doc9", "reset");
  check(rUnstartedReset.ok && rUnstartedReset.reason === "the agent hasn't started", "unstarted reset ok");
  check(chats.load("thread:doc9:bob") === null, "unstarted reset clears ChatTables");
  check(
    wBob9.events.some((m) => m.type === "agent" && m.thread === "embedded" && (m.ev as { t?: string })?.t === "reset"),
    "unstarted clearConversation emits embedded reset event"
  );
  check((await pa.conversation("bob", "doc9")).items.length === 0, "cleared cold conversation is empty");
  wBob9.leave();

  // 2. agentControl("model"): unstarted missing cfg, unstarted ok, invalid/undefined/unavailable models, same vs switched thread
  missingCfg = true;
  const rModOff = await pa.agentControl("carol", "doc1", "model", "sonnet");
  check(!rModOff.ok && rModOff.reason === "the embedded agent isn't configured", "model switch when unconfigured");
  missingCfg = false;
  const wCarol = makePanelWaiter(pa, "https://erga.example/api/agent/events?doc=doc1", "carol");
  const rModOpen = await pa.agentControl("carol", "doc1", "model", "sonnet");
  check(rModOpen.ok && (rModOpen as { log?: unknown }).log === undefined, "model switch on same embedded thread omits log");
  check(
    wCarol.events.some((m) => m.type === "model" && m.choice === "sonnet" && m.log === undefined),
    "panel model event omits log when thread unchanged"
  );
  const rModUndef = await pa.agentControl("carol", "doc1", "model", undefined);
  check(!rModUndef.ok && rModUndef.reason === "that model isn't one you can use now", "undefined model rejected");
  const rModBad = await pa.agentControl("carol", "doc1", "model", "bogus");
  check(!rModBad.ok && rModBad.reason === "that model isn't one you can use now", "bogus model rejected");
  const rModUnavail = await pa.agentControl("carol", "doc1", "model", "gpt-5.4");
  check(!rModUnavail.ok && rModUnavail.reason === "that model isn't one you can use now", "unconfigured provider model rejected");
  // Connect a bridge then switch back to embedded -> thread changed -> log included!
  const bCarol = {
    sockId: "sb-carol",
    info: { login: "carol", grantId: "g1", label: "Local", onlyDoc: null, origin: "https://erga.example" },
    send: () => {},
    close: () => {},
  };
  await pa.bridgeMessage(
    bCarol,
    JSON.stringify({ type: "hello", id: "bc", agent: "claude", label: "Local", doc: "doc1" } satisfies FromBridge)
  );
  const rSwitchEmb = await pa.agentControl("carol", "doc1", "model", "haiku");
  check(rSwitchEmb.ok && (rSwitchEmb as { log?: unknown }).log !== undefined, "switching local -> embedded includes log");
  // Existing live session in this.agents is reused on model switch (not re-created from empty SQLite -> kills L739 if (!s) -> if (true))
  await pa.agentControl("carol", "doc1", "model", "script");
  const idleCarol = wCarol.nextIdle();
  await pa.agentPrompt("carol", "https://erga.example", '@script [{"text":"keep-live"}]', null, undefined, "doc1");
  await idleCarol;
  chats.clear("thread:doc1:carol");
  await pa.agentControl("carol", "doc1", "model", "haiku");
  check(
    (await pa.conversation("carol", "doc1")).items.length > 0,
    "live session reused on model switch and conversation() prefers live over SQLite"
  );
  wCarol.leave();

  // 3. Embedded tool approval (deny + approve + missing callId)
  const panel = () => makePanelWaiter(pa, "https://erga.example/api/agent/events?doc=doc1", "ada");
  let wAda = panel();
  const restart = () => {
    wAda.leave();
    pa = new PersonAgents(deps);
    wAda = panel();
  };
  const ask1P = wAda.next(
    (m) =>
      m.type === "agent" && (m.ev as { t?: string; status?: string })?.t === "tool" && (m.ev as { status?: string }).status === "asking"
  );
  const idleAsk1 = wAda.nextIdle();
  await pa.agentPrompt(
    "ada",
    "https://erga.example",
    '@script [{"tool":"documents","args":{"op":"delete_document","document":"doc2"}},{"text":"after-deny"}]',
    null,
    undefined,
    "doc1"
  );
  const ask1 = await ask1P;
  await idleAsk1;
  const callId1 = (ask1.ev as { id: string }).id;
  // Missing callId fails with exact reason
  const rNoId = await pa.agentControl("ada", "doc1", "approve", undefined);
  check(!rNoId.ok && rNoId.reason === "that call no longer waits for your answer", "missing callId on asking fails");
  restart();
  check(
    (await pa.conversation("ada", "doc1")).items.some((i) => i.kind === "tool" && i.status === "asking" && i.id === callId1),
    "cold question survives"
  );
  // Deny refuses execution
  const idleAfterDeny = wAda.nextIdle();
  const rDeny = await pa.agentControl("ada", "doc1", "deny", callId1);
  check(rDeny.ok, "deny asking call succeeds");
  await idleAfterDeny;
  check(deletedDocs.length === 0, "denied delete_document did NOT run");

  // Second asking turn -> approve executes delete_document
  const ask2P = wAda.next(
    (m) =>
      m.type === "agent" && (m.ev as { t?: string; status?: string })?.t === "tool" && (m.ev as { status?: string }).status === "asking"
  );
  const idleAsk2 = wAda.nextIdle();
  await pa.agentPrompt(
    "ada",
    "https://erga.example",
    '@script [{"tool":"documents","args":{"op":"delete_document","document":"doc2"}},{"text":"after-approve"}]',
    null,
    undefined,
    "doc1"
  );
  const ask2 = await ask2P;
  await idleAsk2;
  const callId2 = (ask2.ev as { id: string }).id;
  restart();
  const idleAfterApprove = wAda.nextIdle();
  const approvals = await Promise.all([1, 2].map(() => pa.agentControl("ada", "doc1", "approve", callId2)));
  check(approvals.filter((r) => r.ok).length === 1, "two cold approvals run the call once");
  await idleAfterApprove;
  check(deletedDocs.length === 1 && deletedDocs[0] === "doc2", "approved delete_document executed");

  // Live conversation returns in-memory agent log; live reset clears it
  check((await pa.conversation("ada", "doc1")).items.length > 0, "live conversation non-empty");
  const cleared = await pa.clearConversation("ada", "doc1");
  check(cleared.items.length === 0 && (await pa.conversation("ada", "doc1")).items.length === 0, "live clearConversation resets");
  wAda.leave();

  // 4. wake(): thread:doc2:ada, you:ada (doc=null), bogus scope, missing origin
  const oldAt = Date.now() - STALE_MS - 5000;
  const saveStale = (scope: string, meta: Record<string, string>) =>
    chats.save(scope, {
      messages: { from: 0, items: [{ role: "user", content: [{ type: "text", text: '@script [{"text":"woken"}]' }] }] },
      log: { from: 0, items: [{ kind: "user", text: "wake" }] },
      state: { running: true, queued: [], calls: {}, model: null, bound: null, stable: 1, meta, at: oldAt },
    });
  saveStale("bogus-scope", { origin: "https://erga.example" });
  saveStale("thread:doc3:ada", {}); // missing origin -> skipped
  saveStale("you:dana", { origin: "https://erga.example", name: "Dana" });
  saveStale("thread:doc4:dana", { origin: "https://erga.example", name: "Dana" });
  const wDanaYou = makePanelWaiter(pa, "https://erga.example/api/agent/events", "dana");
  const wDanaDoc = makePanelWaiter(pa, "https://erga.example/api/agent/events?doc=doc4", "dana");
  const idleDanaYou = wDanaYou.nextIdle();
  const idleDanaDoc = wDanaDoc.nextIdle();
  const more = await pa.wake();
  check(more === true, "wake returns true when stale rows exist");
  await Promise.all([idleDanaYou, idleDanaDoc]);
  check(
    (await pa.conversation("dana", null)).items.some((i) => i.kind === "assistant"),
    "wake resumed you:dana"
  );
  check(
    (await pa.conversation("dana", "doc4")).items.some((i) => i.kind === "assistant"),
    "wake resumed thread:doc4:dana"
  );
  check(chats.load("thread:doc3:ada")?.state.running === true, "missing origin row not started");
  wDanaYou.leave();
  wDanaDoc.leave();
  return true;
}
