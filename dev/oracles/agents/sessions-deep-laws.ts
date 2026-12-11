// Deep behavioral, protocol, persistence, and scheduleFrom race oracles for agents/person/sessions.ts.
import { Arbitrary, Redacted, Schema } from "effect";
import { ChatTables, STALE_MS } from "../../../agents/chat-store.ts";
import type { AgentConfig } from "../../../agents/models.ts";
import { dailyLimit, docOf, PersonAgents } from "../../../agents/person/sessions.ts";
import type { AgentSockets, BridgeSocketEntry } from "../../../agents/person/sockets.ts";
import type { FromBridge } from "../../../contracts/bridge/protocol.ts";
import { PING, PONG } from "../../../contracts/room/socket.ts";
import type { BlobStore } from "../../../document/store/blobs.ts";
import type { Directory } from "../../../server/directory/index.ts";
import type { Platform } from "../../../server/platform.ts";
import { objectSql } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, pass, scheduleFrom, type Verdict } from "../index.ts";
import { type AuthSessionsCase, PERSON_SESSIONS_AUTH_CASES, runAuthSessionsCase } from "./person-sessions-auth-checks.ts";
import { type BridgeSessionsCase, PERSON_SESSIONS_BRIDGE_CASES, runBridgeSessionsCase } from "./person-sessions-bridge-checks.ts";
import { type CoreSessionsCase, PERSON_SESSIONS_CORE_CASES, runCoreSessionsCase } from "./person-sessions-core-checks.ts";

function makeFullPlatform(
  opts: {
    cfg?: AgentConfig | { missing: string } | (() => Promise<AgentConfig | { missing: string }>);
    dailyMax?: number | null;
    serverTokens?: number;
    isAdmin?: boolean;
    openRole?: "owner" | "editor" | "viewer" | null;
    onActivityAdd?: (login: string, usage: Record<string, number>) => void;
    onTurnDoneFetch?: () => void;
  } = {}
): Platform {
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
    agentSettings: async () => (typeof opts.cfg === "function" ? opts.cfg() : (opts.cfg ?? defaultCfg)),
    docs: {
      fetch: async () => {
        opts.onTurnDoneFetch?.();
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    },
    directory: {
      route: async (id: string) => ({ id, owner: "ada" }),
      openAs: async (_who: unknown, _kind: string, id: string) =>
        opts.openRole === null ? null : { doc: { id, owner: "ada", slug: "notes" }, role: opts.openRole ?? "editor" },
      users: {
        isAdmin: async () => opts.isAdmin ?? false,
        actsAsAdmin: async () => opts.isAdmin ?? false,
      },
      config: {
        get: async (k: string) => {
          if (k === "agent_daily_tokens") return opts.dailyMax === undefined ? null : opts.dailyMax;
          if (k === "feedback") return false;
          return null;
        },
      },
      activity: {
        serverTokens: async () => opts.serverTokens ?? 0,
        add: async (login: string, usage: Record<string, number>) => opts.onActivityAdd?.(login, usage),
      },
      deploys: { hasDeployer: async () => false },
    },
  } as unknown as Platform;
}

function makeBlobStore(): { store: BlobStore; saved: Map<string, Uint8Array> } {
  const saved = new Map<string, Uint8Array>();
  const store: BlobStore = {
    get: async (h) => {
      const b = saved.get(h);
      return b ? { body: b, size: b.byteLength } : null;
    },
    bytes: async (h) => saved.get(h) ?? null,
    head: async (h) => (saved.has(h) ? { size: saved.get(h)!.byteLength } : null),
    put: async (h, b) => {
      const bytes = b instanceof Uint8Array ? b : new Uint8Array(await new Response(b).arrayBuffer());
      saved.set(h, bytes);
    },
  };
  return { store, saved };
}

// ================================================================ 1. PersonAgents Embedded, Bridge & Control Lifecycle

type SessionsDeepCase =
  | "daily-limit-and-docof"
  | "embedded-prompt-blobs-cache-wake"
  | "bridge-prompt-control-disconnect"
  | "bridge-protocol-edges"
  | "hibernation-corrupt-and-origins";

defineOracle<SessionsDeepCase>({
  id: "agents.person.sessions-full-lifecycle",
  owns: ["agents/person/sessions.ts"],
  law: {
    id: "AGENTS-SESSIONS-02",
    statement:
      "PersonAgents enforces dailyLimit, docOf, settings cache refresh, embedded prompt/blobs/idempotency/reset/model/wake, bridge prompt/control/disconnect/dismiss/PING/bind/unbind/turn_done, and corrupt-row hibernation recovery.",
    authority: "agents/person/sessions.ts",
  },
  histories: {
    enumerated: [
      { name: "daily-limit-and-docof", history: "daily-limit-and-docof" },
      { name: "embedded-prompt-blobs-cache-wake", history: "embedded-prompt-blobs-cache-wake" },
      { name: "bridge-prompt-control-disconnect", history: "bridge-prompt-control-disconnect" },
      { name: "bridge-protocol-edges", history: "bridge-protocol-edges" },
      { name: "hibernation-corrupt-and-origins", history: "hibernation-corrupt-and-origins" },
    ],
  },
  states: [
    "daily-limit-and-docof",
    "embedded-prompt-blobs-cache-wake",
    "bridge-prompt-control-disconnect",
    "bridge-protocol-edges",
    "hibernation-corrupt-and-origins",
  ],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (kind, observe) => {
        observe("reach", kind);

        if (kind === "daily-limit-and-docof") {
          const dirNull = { config: { get: async () => null }, activity: { serverTokens: async () => 5000 } } as unknown as Directory;
          const dirUnder = { config: { get: async () => 10_000 }, activity: { serverTokens: async () => 9_999 } } as unknown as Directory;
          const dirAt = { config: { get: async () => 10_000 }, activity: { serverTokens: async () => 10_000 } } as unknown as Directory;
          const limNull = await dailyLimit(dirNull, "ada", 100);
          const limUnder = await dailyLimit(dirUnder, "ada", 100);
          const limAt = await dailyLimit(dirAt, "ada", 100);
          const dValid = docOf(new URL("https://erga.example/api/agent?doc=abc-123"));
          const dBadChars = docOf(new URL("https://erga.example/api/agent?doc=BAD!"));
          const dTooLong = docOf(new URL(`https://erga.example/api/agent?doc=${"a".repeat(65)}`));
          const pa = new PersonAgents({ sql: objectSql(), platform: makeFullPlatform() });
          const att = pa.panelAttachment(
            new Request("https://erga.example/api/agent/events?doc=doc1", { headers: { "x-erga-login": "ada" } })
          );
          const attNoDoc = pa.panelAttachment(new Request("https://erga.example/api/agent/events", { headers: { "x-erga-login": "ada" } }));
          const ok =
            limNull === null &&
            limUnder === null &&
            limAt !== null &&
            limAt.includes("10,000") &&
            dValid === "abc-123" &&
            dBadChars === null &&
            dTooLong === null &&
            att.kind === "panel" &&
            att.scope === "thread:doc1:ada" &&
            attNoDoc.scope === "you:ada";
          observe("result", { ok });
          return;
        }

        if (kind === "embedded-prompt-blobs-cache-wake") {
          const sql = objectSql();
          let settingsCalls = 0;
          let failSettings = false;
          const usageRecorded: Record<string, number>[] = [];
          let watched = 0;
          const cfg: AgentConfig = {
            own: {},
            server: { anthropic: Redacted.make("sk-ant"), openai: Redacted.make("sk-oa") },
            mode: "server",
            off: [],
            model: "script",
            effort: "medium",
          };
          const platform = makeFullPlatform({
            cfg: async () => {
              settingsCalls++;
              if (failSettings) throw new Error("cfg-down");
              return cfg;
            },
            onActivityAdd: (_l, u) => usageRecorded.push(u),
          });
          const { store: blobs, saved } = makeBlobStore();
          const pa = new PersonAgents({ sql, platform, blobs, watch: () => watched++ });
          const panelEvs: Record<string, unknown>[] = [];
          let resolveIdle!: () => void;
          const idleP = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("sessions embedded idle timeout")), 3000);
            resolveIdle = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          const leave = pa.join(
            new Request("https://erga.example/api/agent/events?doc=doc1", { headers: { "x-erga-login": "ada" } }),
            (t) => {
              const msg = JSON.parse(t) as Record<string, unknown>;
              panelEvs.push(msg);
              if (
                msg.type === "agent" &&
                (msg.ev as { t?: string; busy?: boolean })?.t === "busy" &&
                !(msg.ev as { busy?: boolean }).busy
              ) {
                resolveIdle();
              }
            }
          );
          // Dead listener gets removed cleanly on throw
          pa.join(new Request("https://erga.example/api/agent/events?doc=doc1", { headers: { "x-erga-login": "ada" } }), () => {
            throw new Error("closed");
          });
          const st1 = await pa.agentState("ada", "doc1", "https://erga.example", "Ada", false);
          const callsAfterFirst = settingsCalls;
          // Cached (fresh = false) must NOT re-fetch settings
          await pa.agentState("ada", "doc1", "https://erga.example", "Ada", false);
          const callsAfterCached = settingsCalls;
          // Fresh (fresh = true) MUST re-fetch settings
          await pa.agentState("ada", "doc1", "https://erga.example", "Ada", true);
          const callsAfterFresh = settingsCalls;
          // Validation: empty prompt & bad attachment
          const rEmpty = await pa.agentPrompt("ada", "https://erga.example", "   ", null, undefined, "doc1");
          const rBadAtt = await pa.agentPrompt("ada", "https://erga.example", "hi", null, "not-an-array", "doc1");
          // Valid prompt with image attachment -> stores blob & runs script model
          const rOk = await pa.agentPrompt(
            "ada",
            "https://erga.example",
            '@script [{"text":"hello","tokens":15}]',
            "ctx",
            [{ kind: "image", name: "a.png", mimeType: "image/png", data: "QUFB", size: 3 }],
            "doc1",
            "Ada",
            "msg-1"
          );
          // Duplicate id is idempotent no-op
          const rDup = await pa.agentPrompt("ada", "https://erga.example", "again", null, undefined, "doc1", "Ada", "msg-1");
          // Wait for script turn busy:false (event-driven, no fixed polling count)
          await idleP;
          // Model switch + approve on idle + reset
          const rModelOk = await pa.agentControl("ada", "doc1", "model", "sonnet");
          const rModelBad = await pa.agentControl("ada", "doc1", "model", "nope");
          const rApproveNoWait = await pa.agentControl("ada", "doc1", "approve", "c1");
          const rReset = await pa.agentControl("ada", "doc1", "reset");
          // Settings failure path on a different user
          failSettings = true;
          const stFail = await pa.agentState("bob", null, "https://erga.example", "Bob", true);
          const rPromptFail = await pa.agentPrompt("bob", "https://erga.example", "hi", null, undefined, null);
          failSettings = false;
          // wake() on a stale running conversation stored in ChatTables
          const chats = new ChatTables(sql);
          chats.save("thread:doc2:ada", {
            messages: { from: 0, items: [{ role: "user", content: [{ type: "text", text: '@script [{"text":"woken"}]' }] }] },
            log: { from: 0, items: [{ kind: "user", text: "wake" }] },
            state: {
              running: true,
              queued: [],
              calls: {},
              model: null,
              bound: null,
              stable: 1,
              meta: { origin: "https://erga.example", name: "Ada" },
              at: Date.now() - STALE_MS - 5000,
            },
          });
          const moreWake = await pa.wake();
          const convAfterReset = await pa.conversation("ada", "doc1");
          leave();
          const ok =
            st1.enabled === true &&
            callsAfterFirst === 1 &&
            callsAfterCached === 1 &&
            callsAfterFresh === 2 &&
            !rEmpty.ok &&
            rEmpty.reason === "say something" &&
            !rBadAtt.ok &&
            rOk.ok &&
            rDup.ok &&
            saved.size === 1 &&
            watched >= 1 &&
            usageRecorded.some((u) => u["out:server"] === 15) &&
            rModelOk.ok === true &&
            rModelBad.ok === false &&
            rApproveNoWait.ok === false &&
            rReset.ok === true &&
            convAfterReset.items.length === 0 &&
            stFail.enabled === false &&
            !rPromptFail.ok &&
            moreWake === true;
          observe("result", { ok });
          return;
        }

        if (kind === "bridge-prompt-control-disconnect") {
          const sql = objectSql();
          const sentToBridge: Record<string, unknown>[] = [];
          let closed = 0;
          let throwOnSend = false;
          const entry: BridgeSocketEntry = {
            sockId: "sb-1",
            info: { login: "ada", grantId: "g1", label: "Local", onlyDoc: null, origin: "https://erga.example" },
            send: (t) => {
              if (throwOnSend) throw new Error("ws gone");
              sentToBridge.push(JSON.parse(t));
            },
            close: () => closed++,
          };
          const panelEvs: Record<string, unknown>[] = [];
          const sockets: AgentSockets = {
            panels: () => [
              {
                kind: "panel",
                login: "ada",
                doc: "doc1",
                scope: "thread:doc1:ada",
                origin: "https://erga.example",
                send: (t) => panelEvs.push(JSON.parse(t)),
              },
            ],
            bridges: () => [entry],
          };
          const pa = new PersonAgents({ sql, platform: makeFullPlatform(), sockets });
          await pa.bridgeMessage(
            entry,
            JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "Local", doc: "doc1" } satisfies FromBridge)
          );
          const stActive = await pa.agentState("ada", "doc1", "https://erga.example");
          // Bridge prompt: empty, bad attachments, valid, duplicate id
          const rEmpty = await pa.agentPrompt("ada", "https://erga.example", "  ", null, undefined, "doc1");
          const rBadAtt = await pa.agentPrompt("ada", "https://erga.example", "hi", null, "bad", "doc1");
          const rPrompt = await pa.agentPrompt("ada", "https://erga.example", "fix page", "ctx", undefined, "doc1", "Ada", "u-1");
          const rDup = await pa.agentPrompt("ada", "https://erga.example", "fix page", null, undefined, "doc1", "Ada", "u-1");
          // Approve/deny on bridge: missing id, valid approve with choice
          const rNoId = await pa.agentControl("ada", "doc1", "approve");
          const rApp = await pa.agentControl("ada", "doc1", "approve", "call-9", "allow_once");
          // Reset on active bridge
          const rReset = await pa.agentControl("ada", "doc1", "reset");
          // Switch to embedded model & back to local:b1 (and bad local choice)
          const rToEmb = await pa.agentControl("ada", "doc1", "model", "sonnet");
          const rBadLocal = await pa.agentControl("ada", "doc1", "model", "local:nope");
          const rToLocal = await pa.agentControl("ada", "doc1", "model", "local:b1");
          // Trigger send failure -> marks bridge disconnected, returns error
          throwOnSend = true;
          const rBrokenPrompt = await pa.agentPrompt("ada", "https://erga.example", "after drop", null, undefined, "doc1");
          const stDisc = await pa.agentState("ada", "doc1", "https://erga.example");
          const rWhileDisc = await pa.agentPrompt("ada", "https://erga.example", "still disc", null, undefined, "doc1");
          const rCtrlDisc = await pa.agentControl("ada", "doc1", "reset");
          // Dismiss disconnected bridge & verify invalid dismiss returns false
          const rBadDismiss = await pa.disconnectAgent("ada", "doc1", "local:nope");
          const rDismiss = await pa.disconnectAgent("ada", "doc1", "local:b1");
          // Dismissed bridge attempting reconnect receives disconnect + close
          const reconnSent: string[] = [];
          let reconnClosed = 0;
          await pa.bridgeMessage(
            {
              sockId: "sb-2",
              info: entry.info,
              send: (t) => reconnSent.push(t),
              close: () => reconnClosed++,
            },
            JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "Local", doc: "doc1", reconnect: true } satisfies FromBridge)
          );
          const ok =
            stActive.enabled &&
            stActive.choice === "local:b1" &&
            !rEmpty.ok &&
            !rBadAtt.ok &&
            rPrompt.ok &&
            rDup.ok &&
            sentToBridge.some((m) => m.type === "prompt" && m.docAddress === "/d/doc1") &&
            !rNoId.ok &&
            rApp.ok &&
            sentToBridge.some((m) => m.type === "answer" && m.id === "call-9" && m.choice === "allow_once") &&
            rReset.ok &&
            sentToBridge.some((m) => m.type === "reset") &&
            rToEmb.ok &&
            !rBadLocal.ok &&
            rToLocal.ok &&
            !rBrokenPrompt.ok &&
            closed >= 1 &&
            stDisc.enabled &&
            "disconnected" in stDisc &&
            stDisc.disconnected === true &&
            !rWhileDisc.ok &&
            !rCtrlDisc.ok &&
            !rBadDismiss.ok &&
            rDismiss.ok &&
            reconnClosed === 1 &&
            reconnSent.some((t) => JSON.parse(t).type === "disconnect");
          observe("result", { ok });
          return;
        }

        if (kind === "bridge-protocol-edges") {
          const sql = objectSql();
          let turnDoneCount = 0;
          const platform = makeFullPlatform({ openRole: "editor", onTurnDoneFetch: () => turnDoneCount++ });
          const pa = new PersonAgents({ sql, platform });
          const s1Out: string[] = [];
          let s1Closed = 0;
          const s1: BridgeSocketEntry = {
            sockId: "s1",
            info: { login: "ada", grantId: "g1", label: "CLI", onlyDoc: null, origin: "https://erga.example" },
            send: (t) => s1Out.push(t),
            close: () => s1Closed++,
          };
          // PING -> PONG, PONG noop, invalid JSON noop, message before hello noop
          await pa.bridgeMessage(s1, PING);
          await pa.bridgeMessage(s1, PONG);
          await pa.bridgeMessage(s1, "{not json");
          await pa.bridgeMessage(s1, JSON.stringify({ type: "bind", doc: "doc1" }));
          // hello -> bind -> event -> unbind -> turn_done -> bridgeClosed
          await pa.bridgeMessage(s1, JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "CLI" } satisfies FromBridge));
          await pa.bridgeMessage(s1, JSON.stringify({ type: "bind", doc: "doc1", label: "Bound" } satisfies FromBridge));
          await pa.bridgeMessage(s1, JSON.stringify({ type: "event", doc: "doc1", ev: { t: "busy", busy: true } } satisfies FromBridge));
          await pa.bridgeMessage(s1, JSON.stringify({ type: "unbind", doc: "doc1" } satisfies FromBridge));
          await pa.bridgeMessage(s1, JSON.stringify({ type: "turn_done", doc: "doc1" } satisfies FromBridge));
          // Re-hello with a second socket for same bridgeId closes s1
          const s2: BridgeSocketEntry = { ...s1, sockId: "s2", send: () => {}, close: () => {} };
          await pa.bridgeMessage(s2, JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "CLI" } satisfies FromBridge));
          await pa.bridgeClosed("s2");
          await pa.bridgeClosed("unknown-sock");
          // joinBridge helper + unstarted embedded reset
          const jb = pa.joinBridge(
            s1.info,
            () => {},
            () => {}
          );
          jb.message(PONG);
          jb.close();
          const rUnstartedReset = await pa.agentControl("bob", "doc9", "reset");
          const ok = s1Out.includes(PONG) && s1Closed === 1 && turnDoneCount === 1 && rUnstartedReset.ok === true;
          observe("result", { ok });
          return;
        }

        // hibernation-corrupt-and-origins: corrupt bridge_sessions row pruned, stale picks pruned, dismissed restored, origin fallback
        const sql = objectSql();
        const pa1 = new PersonAgents({ sql, platform: makeFullPlatform() });
        // Insert a corrupt row + a dropped bridge row + stale pick + dismissed row directly into SQLite
        sql.exec(
          "INSERT INTO bridge_sessions (sock_id, login, bridge_id, origin, bridge) VALUES (?, ?, ?, ?, ?)",
          "bad",
          "ada",
          "bx",
          "",
          "{corrupt"
        );
        sql.exec(
          "INSERT INTO bridge_sessions (sock_id, login, bridge_id, origin, bridge) VALUES (?, ?, ?, ?, ?)",
          "gone-1",
          "ada",
          "b-gone",
          "https://erga.example",
          JSON.stringify({
            id: "b-gone",
            agent: "claude",
            label: "Gone",
            version: "1",
            grantId: "g1",
            onlyDoc: null,
            global: false,
            docs: ["doc1"],
            docLabels: {},
            docThreads: { doc1: "t1" },
            threadId: "t1",
            sessionId: null,
            cwd: null,
            connectedAt: 1,
          })
        );
        sql.exec(
          "INSERT OR REPLACE INTO bridge_state (login, picks, disconnected) VALUES (?, ?, ?)",
          "ada",
          JSON.stringify({ doc1: "local:b-gone", doc2: "local:ghost-bridge" }),
          JSON.stringify({})
        );
        sql.exec("INSERT INTO bridge_dismissed (login, bridge_id) VALUES (?, ?)", "ada", "b-old");
        void pa1;
        const pa2 = new PersonAgents({ sql, platform: makeFullPlatform(), sockets: { panels: () => [], bridges: () => [] } });
        const stDoc1 = await pa2.agentState("ada", "doc1", "https://erga.example");
        const stDoc2 = await pa2.agentState("ada", "doc2", "https://erga.example");
        const remainingSessions = sql.exec<{ sock_id: string }>("SELECT sock_id FROM bridge_sessions");
        const ok =
          remainingSessions.length === 0 &&
          stDoc1.enabled &&
          "disconnected" in stDoc1 &&
          stDoc1.disconnected === true &&
          stDoc2.enabled &&
          stDoc2.choice !== "local:ghost-bridge";
        observe("result", { ok });
      },
    },
  ],
  check: (_s, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("AGENTS-SESSIONS-02", "result", res, exp, "PersonAgents lifecycle check failed") ?? pass;
  },
  determinism: true,
});

// ================================================================ 2. Concurrent notifyPanels Sequence Guard via scheduleFrom

const NotifyRaceSchema = Schema.Struct({
  overlap: Schema.Boolean,
  choices: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))).check(Schema.isMaxLength(6)),
});

type NotifyRace = typeof NotifyRaceSchema.Type;

defineOracle<NotifyRace>({
  id: "agents.person.sessions-notify-race",
  owns: ["agents/person/sessions.ts"],
  law: {
    id: "AGENTS-SESSIONS-03",
    statement:
      "Under arbitrary async interleavings of agentSettings during overlapping bridge connect/disconnect notifications, panelSeqs drops stale panelState emissions so the last model event received by the panel always matches the final bridge state.",
    authority: "agents/person/sessions.ts (`notifyPanels`, `panelSeqs`)",
  },
  arbitrary: Arbitrary.schema(NotifyRaceSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 25,
    constructed: [
      { name: "reverse-order-settings", enters: ["stale-dropped"], build: () => ({ overlap: true, choices: [1, 0, 0] }) },
      { name: "in-order-settings", enters: ["in-order"], build: () => ({ overlap: false, choices: [0, 0, 0] }) },
    ],
  },
  states: ["stale-dropped", "in-order"],
  model: () => ({ lastMatchesFinal: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (plan, observe) => {
        const sched = scheduleFrom(plan.choices);
        let callIdx = 0;
        const cfg: AgentConfig = {
          own: {},
          server: { anthropic: Redacted.make("sk-ant") },
          mode: "server",
          off: [],
          model: "script",
          effort: "medium",
        };
        const platform = makeFullPlatform({
          cfg: () => sched.schedule(Promise.resolve(cfg), `cfg-${callIdx}`, `q${callIdx++}`),
        });
        const sql = objectSql();
        const received: { choice?: string; disconnected?: boolean }[] = [];
        const entry: BridgeSocketEntry = {
          sockId: "s-race",
          info: { login: "ada", grantId: "g1", label: "Local", onlyDoc: null, origin: "https://erga.example" },
          send: () => {},
          close: () => {},
        };
        const sockets: AgentSockets = {
          panels: () => [
            {
              kind: "panel",
              login: "ada",
              doc: "doc1",
              scope: "thread:doc1:ada",
              origin: "https://erga.example",
              send: (t) => {
                const parsed = JSON.parse(t) as { type?: string; choice?: string; disconnected?: boolean };
                if (parsed.type === "model") received.push(parsed);
              },
            },
          ],
          bridges: () => [entry],
        };
        const pa = new PersonAgents({ sql, platform, sockets });
        const p1 = pa.bridgeMessage(
          entry,
          JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "Local", doc: "doc1" } satisfies FromBridge)
        );
        if (!plan.overlap) {
          await sched.waitIdle();
          await p1;
        }
        const p2 = pa.bridgeClosed("s-race");
        await sched.waitIdle();
        await Promise.all([p1, p2]);
        if (received.length === 1) observe("reach", "stale-dropped");
        else observe("reach", "in-order");
        const last = received.at(-1);
        const lastMatchesFinal = last?.choice === "local:b1" && last?.disconnected === true;
        observe("result", { lastMatchesFinal });
      },
    },
  ],
  check: (_p, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("AGENTS-SESSIONS-03", "result", res, exp, "notifyPanels emitted stale state after newer state") ?? pass;
  },
  determinism: true,
});

// ================================================================ 3. Embedded Core & Control Laws

defineOracle<CoreSessionsCase>({
  id: "agents.person.sessions-core-laws",
  owns: ["agents/person/sessions.ts"],
  law: {
    id: "AGENTS-SESSIONS-04",
    statement:
      "PersonAgents enforces dailyLimit, settings cache TTL and error messages, embedded admin/here/page/turnDone/token accounting, attachment/blob/dedup/context handling, modelChanged gating, tool approval/denial, wake, and clearConversation.",
    authority: "agents/person/sessions.ts",
  },
  histories: {
    fixed: [...PERSON_SESSIONS_CORE_CASES],
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (kind, observe) => {
        const ok = await runCoreSessionsCase(kind);
        observe("result", { ok });
      },
    },
  ],
  check: (_p, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("AGENTS-SESSIONS-04", "result", res, exp, "PersonAgents core law failed") ?? pass;
  },
  determinism: false,
});

// ================================================================ 4. Bridge Hydration, Protocol, Rooms, Problems, Eviction & Auth Laws

defineOracle<BridgeSessionsCase | AuthSessionsCase>({
  id: "agents.person.sessions-bridge-security-laws",
  owns: ["agents/person/sessions.ts"],
  law: {
    id: "AGENTS-SESSIONS-05",
    statement:
      "PersonAgents enforces bridge hydration, local log persistence/busy cleanup, origin fallbacks, onlyDoc isolation, update offers, panel scoping, room/problem delegation, 4401 eviction with tombstones, and per-socket FIFO auth gating.",
    authority: "agents/person/sessions.ts",
  },
  histories: {
    fixed: [...PERSON_SESSIONS_BRIDGE_CASES, ...PERSON_SESSIONS_AUTH_CASES],
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (kind, observe) => {
        const ok =
          kind === "bridge-protocol-onlydoc-update-event-log-turndone" || kind === "rooms-problems-evict-and-bridge-auth-gate"
            ? await runAuthSessionsCase(kind)
            : await runBridgeSessionsCase(kind);
        observe("result", { ok });
      },
    },
  ],
  check: (_p, trace, exp): Verdict => {
    const res = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("AGENTS-SESSIONS-05", "result", res, exp, "PersonAgents bridge/security law failed") ?? pass;
  },
  determinism: false,
});
