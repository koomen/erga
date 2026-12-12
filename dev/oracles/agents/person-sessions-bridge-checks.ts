// Targeted checks for PersonAgents bridge hydration, local log persistence, busy cleanup, prompts, control, dismiss, and panel scoping.
import { Redacted } from "effect";
import { ChatTables } from "../../../agents/chat-store.ts";
import type { AgentConfig } from "../../../agents/models.ts";
import { localScopeOf } from "../../../agents/person/bridge.ts";
import { PersonAgents } from "../../../agents/person/sessions.ts";
import type { BridgeSocketEntry, PanelSocketEntry } from "../../../agents/person/sockets.ts";
import type { FromBridge } from "../../../contracts/bridge/protocol.ts";
import type { Platform } from "../../../server/platform.ts";
import { objectSql } from "../../../tests/helpers/memory-sql.ts";
import type { FixedHistory } from "../index.ts";

export type BridgeSessionsCase =
  | "hydration-live-dropped-picks-dismissed-origins"
  | "local-logs-save-clear-busy-and-disconnect"
  | "bridge-prompt-control-dismiss-notify-scoping";

export function check(cond: boolean, label: string): void {
  if (!cond) throw new Error(`assertion failed: ${label}`);
}

export interface BridgePlatformOpts {
  cfg?: AgentConfig | { missing: string } | (() => Promise<AgentConfig | { missing: string }>);
  routeFn?: (id: string) => Promise<{ id: string; owner: string } | null>;
  openAsFn?: (
    who: Record<string, unknown>,
    kind: string,
    id: string
  ) => Promise<{ doc: { id: string; owner: string; slug: string }; role: "owner" | "editor" | "viewer" } | null>;
  onTurnDone?: (req: Request) => Promise<Response> | Response;
  grantsLive?: (login: string, grantId: string) => Promise<boolean>;
  usersAllowed?: (login: string) => Promise<boolean>;
  assetsFn?: (req: Request) => Promise<Response>;
}

export function makeBridgePlatform(opts: BridgePlatformOpts = {}): Platform {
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
    ...(opts.assetsFn ? { assets: opts.assetsFn } : {}),
    ...(opts.grantsLive ? { grants: { live: opts.grantsLive } } : {}),
    agentSettings: async () => (typeof opts.cfg === "function" ? opts.cfg() : (opts.cfg ?? defaultCfg)),
    docs: {
      fetch: async (_doc: unknown, req: Request) =>
        opts.onTurnDone ? opts.onTurnDone(req) : new Response(JSON.stringify({ ok: true }), { status: 200 }),
    },
    directory: {
      route: opts.routeFn ?? (async (id: string) => ({ id, owner: "ada" })),
      openAs:
        opts.openAsFn ??
        (async (_who: Record<string, unknown>, _kind: string, id: string) => ({
          doc: { id, owner: "ada", slug: "notes" },
          role: "editor" as const,
        })),
      users: {
        isAdmin: async () => false,
        actsAsAdmin: async () => false,
        ...(opts.usersAllowed ? { allowed: opts.usersAllowed } : {}),
      },
      config: { get: async () => null },
      activity: { serverTokens: async () => 0, add: async () => {} },
      deploys: { hasDeployer: async () => false },
    },
  } as unknown as Platform;
}

function makeBridgeRow(id: string, docs: string[], extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    id,
    agent: "claude",
    label: `Label-${id}`,
    version: "1",
    grantId: "g1",
    onlyDoc: null,
    global: false,
    docs,
    docLabels: {},
    docThreads: Object.fromEntries(docs.map((d) => [d, `t-${id}-${d}`])),
    threadId: `t-${id}`,
    sessionId: null,
    cwd: null,
    connectedAt: 1,
    ...extra,
  });
}

export const PERSON_SESSIONS_BRIDGE_CASES: readonly FixedHistory<BridgeSessionsCase>[] = [
  { name: "hydration-live-dropped-picks-dismissed-origins", history: "hydration-live-dropped-picks-dismissed-origins" },
  { name: "local-logs-save-clear-busy-and-disconnect", history: "local-logs-save-clear-busy-and-disconnect" },
  { name: "bridge-prompt-control-dismiss-notify-scoping", history: "bridge-prompt-control-dismiss-notify-scoping" },
];

export async function runBridgeSessionsCase(kind: BridgeSessionsCase): Promise<boolean> {
  if (kind === "hydration-live-dropped-picks-dismissed-origins") {
    const sql = objectSql();
    void new PersonAgents({ sql, platform: makeBridgePlatform() });
    sql.exec(
      "INSERT INTO bridge_sessions (sock_id, login, bridge_id, origin, bridge) VALUES (?, ?, ?, ?, ?)",
      "s-corrupt",
      "ada",
      "bc",
      "",
      "{not-json"
    );
    sql.exec(
      "INSERT INTO bridge_sessions (sock_id, login, bridge_id, origin, bridge) VALUES (?, ?, ?, ?, ?)",
      "s-live1",
      "ada",
      "b-live1",
      "https://row-origin.example",
      makeBridgeRow("b-live1", ["doc1"])
    );
    sql.exec(
      "INSERT INTO bridge_sessions (sock_id, login, bridge_id, origin, bridge) VALUES (?, ?, ?, ?, ?)",
      "s-live1-old",
      "ada",
      "b-live1",
      "",
      makeBridgeRow("b-live1", ["doc1"])
    );
    sql.exec(
      "INSERT INTO bridge_sessions (sock_id, login, bridge_id, origin, bridge) VALUES (?, ?, ?, ?, ?)",
      "s-live2",
      "ada",
      "b-live2",
      "",
      makeBridgeRow("b-live2", ["doc2"])
    );
    sql.exec(
      "INSERT INTO bridge_sessions (sock_id, login, bridge_id, origin, bridge) VALUES (?, ?, ?, ?, ?)",
      "s-drop1",
      "ada",
      "b-drop1",
      "",
      makeBridgeRow("b-drop1", ["doc3"])
    );
    sql.exec(
      "INSERT INTO bridge_sessions (sock_id, login, bridge_id, origin, bridge) VALUES (?, ?, ?, ?, ?)",
      "s-drop2",
      "ada",
      "b-drop2",
      "",
      makeBridgeRow("b-drop2", ["doc4"])
    );
    sql.exec(
      "INSERT INTO bridge_sessions (sock_id, login, bridge_id, origin, bridge) VALUES (?, ?, ?, ?, ?)",
      "s-bob",
      "bob",
      "b-bob",
      "",
      makeBridgeRow("b-bob", ["doc1"])
    );
    sql.exec(
      "INSERT INTO bridge_state (login, picks, disconnected) VALUES (?, ?, ?)",
      "ada",
      JSON.stringify({ doc1: "embedded", doc2: "local:b-live2", doc5: "local:b-disc", doc6: "local:b-ghost", doc7: "embedded" }),
      JSON.stringify({
        doc5: { id: "b-disc", label: "Disc", threadId: "t5", disconnectedAt: 1 },
        doc7: { id: "b-disc7", label: "Disc7", threadId: "t7", disconnectedAt: 1 },
      })
    );
    sql.exec("INSERT INTO bridge_state (login, picks, disconnected) VALUES (?, ?, ?)", "carol", "{bad", "{}");
    sql.exec("INSERT INTO bridge_state (login, picks, disconnected) VALUES (?, ?, ?)", "dana", JSON.stringify({ doc1: "embedded" }), "{}");
    sql.exec("INSERT INTO bridge_dismissed (login, bridge_id) VALUES (?, ?)", "ada", "b-dis1");
    sql.exec("INSERT INTO bridge_dismissed (login, bridge_id) VALUES (?, ?)", "ada", "b-dis2");

    const live1Sent: string[] = [];
    const liveSockets: BridgeSocketEntry[] = [
      {
        sockId: "s-live1",
        info: { login: "ada", grantId: "g1", label: "L1", onlyDoc: null, origin: "" },
        send: (t) => live1Sent.push(t),
        close: () => {},
      },
      {
        sockId: "s-live2",
        info: { login: "ada", grantId: "g1", label: "L2", onlyDoc: null, origin: "" },
        send: () => {},
        close: () => {},
      },
      {
        sockId: "s-bob",
        info: { login: "bob", grantId: "g1", label: "B", onlyDoc: null, origin: "https://bob-entry.example" },
        send: () => {},
        close: () => {},
      },
    ];
    const pa = new PersonAgents({
      sql,
      platform: makeBridgePlatform(),
      sockets: { panels: () => [], bridges: () => liveSockets },
    });

    // Trigger hydration BEFORE agentState("ada", ...) so we verify r.origin ("https://row-origin.example") was loaded from SQLite!
    await pa.bridgeMessage(
      {
        sockId: "s-ada-probe",
        info: { login: "ada", grantId: "g1", label: "Probe", onlyDoc: null, origin: "" },
        send: () => {},
        close: () => {},
      },
      JSON.stringify({ type: "hello", id: "b-probe", agent: "claude", label: "Probe", doc: "doc10" } satisfies FromBridge)
    );
    check(
      sql.exec<{ origin: string }>("SELECT origin FROM bridge_sessions WHERE sock_id = ?", "s-ada-probe")[0]?.origin ===
        "https://row-origin.example",
      "hydrated r.origin seeded this.origins"
    );
    await pa.bridgeClosed("s-ada-probe");

    const stDoc1 = await pa.agentState("ada", "doc1", "https://row-origin.example");
    const stDoc2 = await pa.agentState("ada", "doc2", "https://row-origin.example");
    const stDoc3 = await pa.agentState("ada", "doc3", "https://row-origin.example");
    const stDoc4 = await pa.agentState("ada", "doc4", "https://row-origin.example");
    const stDoc5 = await pa.agentState("ada", "doc5", "https://row-origin.example");
    const stDoc6 = await pa.agentState("ada", "doc6", "https://row-origin.example");
    check(stDoc1.enabled && stDoc1.thread === "embedded", "doc1 kept embedded pick despite live b-live1");
    check(stDoc2.enabled && stDoc2.choice === "local:b-live2" && !("disconnected" in stDoc2), "doc2 kept live b-live2");
    check(stDoc3.enabled && "disconnected" in stDoc3 && stDoc3.choice === "local:b-drop1", "doc3 transitioned dropped b-drop1");
    check(stDoc4.enabled && "disconnected" in stDoc4 && stDoc4.choice === "local:b-drop2", "doc4 transitioned dropped b-drop2");
    check(stDoc5.enabled && "disconnected" in stDoc5 && stDoc5.choice === "local:b-disc", "doc5 kept saved disconnected pick");
    check(stDoc6.enabled && stDoc6.choice !== "local:b-ghost", "doc6 pruned ghost pick");
    const sessIds = sql.exec<{ sock_id: string }>("SELECT sock_id FROM bridge_sessions").map((r) => r.sock_id);
    check(sessIds.length === 3 && !sessIds.includes("s-corrupt") && !sessIds.includes("s-live1-old"), "stale sessions deleted");
    const adaStateRow = sql.exec<{ picks: string }>("SELECT picks FROM bridge_state WHERE login = ?", "ada")[0];
    check(
      adaStateRow !== undefined &&
        !JSON.parse(adaStateRow.picks).doc6 &&
        JSON.parse(adaStateRow.picks).doc1 === "embedded" &&
        JSON.parse(adaStateRow.picks).doc7 === "embedded",
      "pruned ghost pick while preserving embedded picks even alongside disconnected entry"
    );
    // Check bob hydrated origin from entry.info.origin (when r.origin was "")
    await pa.bridgeMessage(
      { sockId: "s-bob2", info: { login: "bob", grantId: "g1", label: "B2", onlyDoc: null, origin: "" }, send: () => {}, close: () => {} },
      JSON.stringify({ type: "hello", id: "b-bob2", agent: "claude", label: "B2", doc: "doc2" } satisfies FromBridge)
    );
    check(
      sql.exec<{ origin: string }>("SELECT origin FROM bridge_sessions WHERE sock_id = ?", "s-bob2")[0]?.origin ===
        "https://bob-entry.example",
      "hydrated r.origin fallback used entry.info.origin"
    );

    let dis1Closed = 0;
    let dis2Closed = 0;
    await pa.bridgeMessage(
      {
        sockId: "r1",
        info: { login: "ada", grantId: "g1", label: "D1", onlyDoc: null, origin: "" },
        send: () => {},
        close: () => dis1Closed++,
      },
      JSON.stringify({ type: "hello", id: "b-dis1", agent: "claude", label: "D1", doc: "doc8", reconnect: true } satisfies FromBridge)
    );
    await pa.bridgeMessage(
      {
        sockId: "r2",
        info: { login: "ada", grantId: "g1", label: "D2", onlyDoc: null, origin: "" },
        send: () => {},
        close: () => dis2Closed++,
      },
      JSON.stringify({ type: "hello", id: "b-dis2", agent: "claude", label: "D2", doc: "doc8", reconnect: true } satisfies FromBridge)
    );
    check(dis1Closed === 1 && dis2Closed === 1, "both dismissed bridges rejected on reconnect");
    let freshClosed = 0;
    await pa.bridgeMessage(
      {
        sockId: "r3",
        info: { login: "ada", grantId: "g1", label: "D1", onlyDoc: null, origin: "" },
        send: () => {},
        close: () => freshClosed++,
      },
      JSON.stringify({ type: "hello", id: "b-dis1", agent: "claude", label: "D1", doc: "doc8" } satisfies FromBridge)
    );
    const stDoc8 = await pa.agentState("ada", "doc8", "https://row-origin.example");
    check(freshClosed === 0 && stDoc8.enabled && stDoc8.choice === "local:b-dis1", "fresh hello allowed");
    const rPromptLive1 = await pa.agentControl("ada", "doc1", "model", "local:b-live1");
    check(rPromptLive1.ok, "select b-live1 works");
    await pa.agentPrompt("ada", "https://row-origin.example", "hi live1", null, undefined, "doc1");
    check(
      live1Sent.some((s) => JSON.parse(s).type === "prompt"),
      "b-live1 socket hydrated live"
    );

    sql.exec(
      "INSERT INTO bridge_sessions (sock_id, login, bridge_id, origin, bridge) VALUES (?, ?, ?, ?, ?)",
      "s-late",
      "eve",
      "b-late",
      "",
      makeBridgeRow("b-late", ["doc9"])
    );
    const stEve = await pa.agentState("eve", "doc9", "https://row-origin.example");
    check(stEve.enabled && stEve.choice !== "local:b-late", "ensureBridges does not re-hydrate");

    const sqlDirty = objectSql();
    void new PersonAgents({ sql: sqlDirty, platform: makeBridgePlatform() });
    sqlDirty.exec(
      "INSERT INTO bridge_state (login, picks, disconnected) VALUES (?, ?, ?)",
      "ada",
      JSON.stringify({ doc1: "local:ghost" }),
      "{}"
    );
    const paDirty = new PersonAgents({ sql: sqlDirty, platform: makeBridgePlatform(), sockets: { panels: () => [], bridges: () => [] } });
    await paDirty.agentState("ada", "doc1", "https://erga.example");
    check(
      sqlDirty.exec("SELECT login FROM bridge_state WHERE login = ?", "ada").length === 0,
      "empty picks & disconnected deletes bridge_state row"
    );

    const sqlStale = objectSql();
    void new PersonAgents({ sql: sqlStale, platform: makeBridgePlatform() });
    sqlStale.exec(
      "INSERT INTO bridge_sessions (sock_id, login, bridge_id, origin, bridge) VALUES (?, ?, ?, ?, ?)",
      "c1",
      "ada",
      "b",
      "",
      "{bad"
    );
    const paStale = new PersonAgents({ sql: sqlStale, platform: makeBridgePlatform(), sockets: { panels: () => [], bridges: () => [] } });
    await paStale.agentState("ada", "doc1", "https://erga.example");
    check(sqlStale.exec("SELECT sock_id FROM bridge_sessions").length === 0, "stale-only hydration deletes corrupt row");

    const sqlClean = objectSql();
    void new PersonAgents({ sql: sqlClean, platform: makeBridgePlatform() });
    sqlClean.exec(
      "INSERT INTO bridge_sessions (sock_id, login, bridge_id, origin, bridge) VALUES (?, ?, ?, ?, ?)",
      "s-cl",
      "ada",
      "b-cl",
      "https://clean.example",
      makeBridgeRow("b-cl", ["doc1"])
    );
    let cleanTx = 0;
    const trackedSql = {
      exec: sqlClean.exec,
      transaction: <T>(fn: () => T) => {
        cleanTx++;
        return sqlClean.transaction(fn);
      },
    };
    const paClean = new PersonAgents({
      sql: trackedSql,
      platform: makeBridgePlatform(),
      sockets: {
        panels: () => [],
        bridges: () => [
          {
            sockId: "s-cl",
            info: { login: "ada", grantId: "g1", label: "CL", onlyDoc: null, origin: "" },
            send: () => {},
            close: () => {},
          },
        ],
      },
    });
    await paClean.agentState("ada", "doc1", "https://clean.example");
    check(cleanTx === 0, "clean hydration performs zero write transactions");

    const sqlDropOnly = objectSql();
    void new PersonAgents({ sql: sqlDropOnly, platform: makeBridgePlatform() });
    sqlDropOnly.exec(
      "INSERT INTO bridge_sessions (sock_id, login, bridge_id, origin, bridge) VALUES (?, ?, ?, ?, ?)",
      "s-dr",
      "ada",
      "b-dr",
      "",
      makeBridgeRow("b-dr", ["doc1"])
    );
    const paDropOnly = new PersonAgents({
      sql: sqlDropOnly,
      platform: makeBridgePlatform(),
      sockets: { panels: () => [], bridges: () => [] },
    });
    await paDropOnly.agentState("ada", "doc1", "https://erga.example");
    check(
      sqlDropOnly.exec("SELECT login FROM bridge_state WHERE login = ?", "ada").length === 1,
      "dropped-only hydration saves disconnected bridge_state"
    );

    const sqlPicksOnly = objectSql();
    const paPicksOnly = new PersonAgents({ sql: sqlPicksOnly, platform: makeBridgePlatform() });
    await paPicksOnly.agentControl("ada", "doc1", "model", "sonnet");
    check(sqlPicksOnly.exec("SELECT login FROM bridge_state WHERE login = ?", "ada").length === 1, "picks-only keeps bridge_state row");

    const sqlDiscOnly = objectSql();
    const paDiscOnly = new PersonAgents({ sql: sqlDiscOnly, platform: makeBridgePlatform() });
    const eDisc: BridgeSocketEntry = {
      sockId: "sd1",
      info: { login: "ada", grantId: "g1", label: "D", onlyDoc: null, origin: "" },
      send: () => {},
      close: () => {},
    };
    await paDiscOnly.bridgeMessage(
      eDisc,
      JSON.stringify({ type: "hello", id: "bd", agent: "claude", label: "D", doc: "doc1" } satisfies FromBridge)
    );
    const savedSess0 = sqlDiscOnly.exec<{ origin: string }>("SELECT origin FROM bridge_sessions WHERE sock_id = ?", "sd1")[0];
    check(savedSess0?.origin === "", "saveBridges saves empty origin when none known");
    await paDiscOnly.bridgeClosed("sd1");
    check(
      sqlDiscOnly.exec("SELECT login FROM bridge_state WHERE login = ?", "ada").length === 1,
      "disconnected-only keeps bridge_state row"
    );

    const sqlOrig = objectSql();
    const paOrig = new PersonAgents({
      sql: sqlOrig,
      platform: makeBridgePlatform(),
      sockets: {
        panels: () => [
          { kind: "panel", login: "other", doc: "d", scope: "thread:d:other", origin: "https://other.example", send: () => {} },
          { kind: "panel", login: "puser", doc: "d", scope: "thread:d:puser", origin: "", send: () => {} },
          { kind: "panel", login: "puser", doc: "d", scope: "thread:d:puser", origin: "https://from-panel.example", send: () => {} },
        ],
        bridges: () => [
          {
            sockId: "ob1",
            info: { login: "other", grantId: "g1", label: "O", onlyDoc: null, origin: "https://other.example" },
            send: () => {},
            close: () => {},
          },
          {
            sockId: "ob2",
            info: { login: "buser", grantId: "g1", label: "B", onlyDoc: null, origin: "https://from-bridge.example" },
            send: () => {},
            close: () => {},
          },
        ],
      },
    });
    await paOrig.agentControl("puser", "doc1", "model", "sonnet");
    await paOrig.agentControl("buser", "doc1", "model", "sonnet");
    await paOrig.agentControl("nuser", "doc1", "model", "sonnet");
    for (const [u, sid, bid] of [
      ["puser", "sp", "bp"],
      ["buser", "sb", "bb"],
      ["nuser", "sn", "bn"],
    ] as const) {
      await paOrig.bridgeMessage(
        { sockId: sid, info: { login: u, grantId: "g1", label: u, onlyDoc: null, origin: "" }, send: () => {}, close: () => {} },
        JSON.stringify({ type: "hello", id: bid, agent: "claude", label: u, doc: "doc1" } satisfies FromBridge)
      );
    }
    const origOfRow = (sid: string) =>
      sqlOrig.exec<{ origin: string }>("SELECT origin FROM bridge_sessions WHERE sock_id = ?", sid)[0]?.origin;
    check(origOfRow("sp") === "https://from-panel.example", "originOf falls back to panel socket and saveBridges uses origins map");
    check(origOfRow("sb") === "https://from-bridge.example", "originOf falls back to bridge socket");
    check(origOfRow("sn") === "http://localhost", "originOf falls back to http://localhost");
    await paOrig.bridgeMessage(
      {
        sockId: "sp2",
        info: { login: "puser", grantId: "g1", label: "P2", onlyDoc: null, origin: "https://sock-wins.example" },
        send: () => {},
        close: () => {},
      },
      JSON.stringify({ type: "hello", id: "bp2", agent: "claude", label: "P2", doc: "doc2" } satisfies FromBridge)
    );
    check(origOfRow("sp2") === "https://sock-wins.example", "saveBridges prefers sock.info.origin");
    await paOrig.agentState("puser", "doc1", "https://known-wins.example");
    await paOrig.agentControl("puser", "doc1", "model", "haiku");
    await paOrig.bridgeMessage(
      {
        sockId: "sp3",
        info: { login: "puser", grantId: "g1", label: "P3", onlyDoc: null, origin: "" },
        send: () => {},
        close: () => {},
      },
      JSON.stringify({ type: "hello", id: "bp3", agent: "claude", label: "P3", doc: "doc3" } satisfies FromBridge)
    );
    check(origOfRow("sp3") === "https://known-wins.example", "originOf returns known origin ahead of panel socket");
    return true;
  }

  if (kind === "local-logs-save-clear-busy-and-disconnect") {
    const sql = objectSql();
    const chats = new ChatTables(sql);
    const pa = new PersonAgents({ sql, platform: makeBridgePlatform() });

    let b1Closed = 0;
    const b1: BridgeSocketEntry = {
      sockId: "s-b1",
      info: { login: "ada", grantId: "g1", label: "B1", onlyDoc: null, origin: "https://erga.example" },
      send: () => {},
      close: () => b1Closed++,
    };
    const b2: BridgeSocketEntry = {
      sockId: "s-b2",
      info: { login: "ada", grantId: "g1", label: "B2", onlyDoc: null, origin: "https://erga.example" },
      send: () => {},
      close: () => {},
    };
    const bBound: BridgeSocketEntry = {
      sockId: "s-bound",
      info: { login: "ada", grantId: "g1", label: "BB", onlyDoc: null, origin: "https://erga.example" },
      send: () => {},
      close: () => {},
    };
    await pa.bridgeMessage(
      b1,
      JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "B1", threadId: "t-global" } satisfies FromBridge)
    );
    await pa.bridgeMessage(
      bBound,
      JSON.stringify({ type: "hello", id: "b-bound", agent: "claude", label: "BB", doc: "doc1", threadId: "t-doc1" } satisfies FromBridge)
    );
    await pa.bridgeMessage(
      b2,
      JSON.stringify({ type: "hello", id: "b2", agent: "claude", label: "B2", doc: "doc3", threadId: "t-doc3" } satisfies FromBridge)
    );
    await pa.agentControl("ada", "doc1", "model", "sonnet");
    await pa.agentControl("ada", "doc2", "model", "local:b1");

    const bOld: BridgeSocketEntry = {
      sockId: "s-old-d5",
      info: { login: "ada", grantId: "g1", label: "Old", onlyDoc: null, origin: "https://erga.example" },
      send: () => {},
      close: () => {},
    };
    await pa.bridgeMessage(
      bOld,
      JSON.stringify({ type: "hello", id: "b-old", agent: "claude", label: "Old", doc: "doc5", threadId: "t-doc5" } satisfies FromBridge)
    );
    await pa.bridgeClosed("s-old-d5");
    (await pa.conversation("ada", "doc5")).busy = true;

    await pa.bridgeMessage(bBound, JSON.stringify({ type: "event", doc: "doc1", ev: { t: "user", text: "u1" } } satisfies FromBridge));
    await pa.bridgeMessage(bBound, JSON.stringify({ type: "event", doc: "doc1", ev: { t: "busy", busy: true } } satisfies FromBridge));
    await pa.bridgeMessage(b1, JSON.stringify({ type: "event", doc: "doc2", ev: { t: "user", text: "u2" } } satisfies FromBridge));
    await pa.bridgeMessage(b1, JSON.stringify({ type: "event", doc: "doc2", ev: { t: "busy", busy: true } } satisfies FromBridge));
    await pa.bridgeMessage(b1, JSON.stringify({ type: "event", doc: null, ev: { t: "user", text: "ug" } } satisfies FromBridge));
    await pa.bridgeMessage(b1, JSON.stringify({ type: "event", doc: null, ev: { t: "busy", busy: true } } satisfies FromBridge));
    await pa.bridgeMessage(b2, JSON.stringify({ type: "event", doc: "doc3", ev: { t: "busy", busy: true } } satisfies FromBridge));

    const scopeDoc1 = localScopeOf("ada", "doc1", "b-bound", "t-doc1");
    const scopeDoc2 = localScopeOf("ada", "doc2", "b1", "t-global");
    const scopeNull = localScopeOf("ada", null, "b1", "t-global");
    const storedDoc1 = chats.load(scopeDoc1)!;
    const storedNull = chats.load(scopeNull);
    check(
      storedDoc1 !== null &&
        storedDoc1.state.running === false &&
        storedDoc1.state.meta.doc === "doc1" &&
        storedDoc1.state.meta.busy === "1",
      "saveLocalLog doc1 meta"
    );
    check(storedDoc1.log.length === 1 && storedDoc1.log[0]!.kind === "user", "incremental busy save preserves item 0");
    check(storedNull?.state.meta.doc === undefined && storedNull?.state.meta.busy === "1", "saveLocalLog doc=null omits meta.doc");

    const paReload = new PersonAgents({
      sql,
      platform: makeBridgePlatform(),
      sockets: { panels: () => [], bridges: () => [b1, bBound, b2] },
    });
    await paReload.agentControl("ada", "doc1", "model", "local:b-bound");
    const convLive = await paReload.conversation("ada", "doc1");
    check(convLive.busy === true && convLive.items.length === 1, "localLogOf live restores busy:true");
    chats.clear(scopeDoc1);
    check((await paReload.conversation("ada", "doc1")).items.length === 1, "localLogOf returns cached log");
    chats.save(scopeDoc1, {
      messages: { from: 0, items: [] },
      log: { from: 0, items: storedDoc1.log },
      state: storedDoc1.state,
    });

    let notifyResolved = false;
    const discP = pa.bridgeClosed("s-b1").then(() => {
      notifyResolved = true;
    });
    check(discP instanceof Promise, "bridgeClosed returns Promise");
    await discP;
    check(notifyResolved && b1Closed === 1, "bridgeClosed closed b1 and awaited notify");
    check((await pa.conversation("ada", "doc2")).busy === false, "picked doc2 busy cleared via disconnected loop");
    check((await pa.conversation("ada", null)).busy === false, "global doc=null busy cleared");
    check(chats.load(scopeDoc2)?.state.meta.busy === undefined, "doc2 meta.busy cleared in SQLite");
    check(chats.load(scopeNull)?.state.meta.busy === undefined, "null meta.busy cleared in SQLite");
    check(chats.load(scopeDoc1)?.state.meta.busy === "1", "bBound doc1 still busy while bBound live");
    check((await pa.conversation("ada", "doc3")).busy === true, "other bridge b2 stays busy");
    check((await pa.conversation("ada", "doc5")).busy === true, "other disconnected bridge bOld stays busy (d.id != bridgeId)");
    check(chats.load(localScopeOf("ada", "*", "b1", "t-global")) === null, "no bogus log created for k='*'");

    await pa.bridgeClosed("s-bound");
    check(chats.load(scopeDoc1)?.state.meta.busy === undefined, "bBound disconnect cleared doc1 busy via had.docs");
    check(chats.load(localScopeOf("ada", null, "b-bound", "t-doc1")) === null, "non-global bBound did not touch null log");

    await pa.bridgeMessage(b1, JSON.stringify({ type: "event", doc: "doc2", ev: { t: "text", delta: "ignored" } } satisfies FromBridge));
    check((await pa.conversation("ada", "doc2")).items.length === 1, "old sockId ignored after disconnect");

    chats.save(scopeDoc2, {
      messages: { from: 0, items: [] },
      log: { from: 0, items: [{ kind: "user", text: "u2" }] },
      state: { ...storedDoc1.state, meta: { ...storedDoc1.state.meta, busy: "1" } },
    });
    const paAfterDisc = new PersonAgents({ sql, platform: makeBridgePlatform(), sockets: { panels: () => [], bridges: () => [b2] } });
    const convDisc = await paAfterDisc.conversation("ada", "doc2");
    check(convDisc.busy === false && convDisc.items.length === 1, "localLogOf disconnected uses restoredLog with busy:false");

    const bNg: BridgeSocketEntry = {
      sockId: "s-ng",
      info: { login: "bob", grantId: "g1", label: "NG", onlyDoc: null, origin: "" },
      send: () => {},
      close: () => {},
    };
    await pa.bridgeMessage(
      bNg,
      JSON.stringify({ type: "hello", id: "bng", agent: "claude", label: "NG", doc: "doc4", threadId: "t-ng" } satisfies FromBridge)
    );
    await pa.bridgeClosed("s-ng");
    check(chats.load(localScopeOf("bob", "doc4", "bng", "t-ng")) === null, "clearLocalBusy skips non-busy doc");
    check(chats.load(localScopeOf("bob", null, "bng", "t-ng")) === null, "non-global disconnect skips null doc");

    let sNewClosed = 0;
    const sNewSent: string[] = [];
    const sNew: BridgeSocketEntry = {
      sockId: "s-new",
      info: { login: "carol", grantId: "g1", label: "C", onlyDoc: null, origin: "https://erga.example" },
      send: (t) => sNewSent.push(t),
      close: () => sNewClosed++,
    };
    const sOld: BridgeSocketEntry = {
      sockId: "s-old",
      info: { login: "carol", grantId: "g1", label: "C", onlyDoc: null, origin: "https://erga.example" },
      send: () => {
        void pa.bridgeMessage(
          sNew,
          JSON.stringify({ type: "hello", id: "bc", agent: "claude", label: "C", doc: "doc1" } satisfies FromBridge)
        );
        throw new Error("old socket broke");
      },
      close: () => {},
    };
    await pa.bridgeMessage(
      sOld,
      JSON.stringify({ type: "hello", id: "bc", agent: "claude", label: "C", doc: "doc1" } satisfies FromBridge)
    );
    const rBroken = await pa.agentPrompt("carol", "https://erga.example", "trigger swap", null, undefined, "doc1");
    check(!rBroken.ok && sNewClosed === 0, "stale sockId guard did not close newer s-new");
    const rAfterSwap = await pa.agentPrompt("carol", "https://erga.example", "on new socket", null, undefined, "doc1");
    check(rAfterSwap.ok && sNewSent.some((s) => JSON.parse(s).text === "on new socket"), "s-new remains live");
    return true;
  }

  // bridge-prompt-control-dismiss-notify-scoping
  const sql = objectSql();
  const chatsB = new ChatTables(sql);
  let routeFail = false;
  let routeHook: (() => Promise<void>) | null = null;
  let delayCfg = false;
  let cfgCallCount = 0;
  let releaseCfg: Array<() => void> = [];
  const platform = makeBridgePlatform({
    routeFn: async (id) => {
      if (routeHook) {
        const fn = routeHook;
        routeHook = null;
        await fn();
      }
      if (routeFail) throw new Error("route-err");
      return { id, owner: "ada" };
    },
    cfg: async () => {
      cfgCallCount++;
      if (delayCfg) await new Promise<void>((r) => releaseCfg.push(r));
      return {
        own: {},
        server: { anthropic: Redacted.make("sk-ant") },
        mode: "server",
        off: [],
        model: "script",
        effort: "medium",
      };
    },
  });

  const pAdaDoc1: Record<string, unknown>[] = [];
  const pAdaDoc2: Record<string, unknown>[] = [];
  const pAdaNull: Record<string, unknown>[] = [];
  const pBobDoc1: Record<string, unknown>[] = [];
  const pCarol1: Record<string, unknown>[] = [];
  const pCarol2: Record<string, unknown>[] = [];
  const panels: PanelSocketEntry[] = [
    {
      kind: "panel",
      login: "ada",
      doc: "doc1",
      scope: "thread:doc1:ada",
      origin: "https://erga.example",
      send: () => {
        throw new Error("dead panel");
      },
    },
    {
      kind: "panel",
      login: "ada",
      doc: "doc1",
      scope: "thread:doc1:ada",
      origin: "https://erga.example",
      send: (t) => pAdaDoc1.push(JSON.parse(t)),
    },
    {
      kind: "panel",
      login: "ada",
      doc: "doc2",
      scope: "thread:doc2:ada",
      origin: "https://erga.example",
      send: (t) => pAdaDoc2.push(JSON.parse(t)),
    },
    { kind: "panel", login: "ada", doc: null, scope: "you:ada", origin: "https://erga.example", send: (t) => pAdaNull.push(JSON.parse(t)) },
    {
      kind: "panel",
      login: "bob",
      doc: "doc1",
      scope: "thread:doc1:bob",
      origin: "https://erga.example",
      send: (t) => pBobDoc1.push(JSON.parse(t)),
    },
    {
      kind: "panel",
      login: "carol",
      doc: "doc1",
      scope: "thread:doc1:carol",
      origin: "https://erga.example",
      send: (t) => pCarol1.push(JSON.parse(t)),
    },
    {
      kind: "panel",
      login: "carol",
      doc: "doc2",
      scope: "thread:doc2:carol",
      origin: "https://erga.example",
      send: (t) => pCarol2.push(JSON.parse(t)),
    },
  ];
  const sentB1: Record<string, unknown>[] = [];
  let throwSend = false;
  let throwClose = false;
  let b1Closed = 0;
  const b1: BridgeSocketEntry = {
    sockId: "s-b1",
    info: { login: "ada", grantId: "g1", label: "B1", onlyDoc: null, origin: "https://erga.example" },
    send: (t) => {
      if (throwSend) throw new Error("send-boom");
      sentB1.push(JSON.parse(t));
    },
    close: () => {
      b1Closed++;
      if (throwClose) throw new Error("close-boom");
    },
  };
  const pa = new PersonAgents({ sql, platform, sockets: { panels: () => panels, bridges: () => [b1] } });
  const joinAda1: Record<string, unknown>[] = [];
  const joinAda2: Record<string, unknown>[] = [];
  const joinBob1: Record<string, unknown>[] = [];
  const leave1 = pa.join(new Request("https://erga.example/api/agent/events?doc=doc1", { headers: { "x-erga-login": "ada" } }), (t) =>
    joinAda1.push(JSON.parse(t))
  );
  const leave2 = pa.join(new Request("https://erga.example/api/agent/events?doc=doc2", { headers: { "x-erga-login": "ada" } }), (t) =>
    joinAda2.push(JSON.parse(t))
  );
  const leave3 = pa.join(new Request("https://erga.example/api/agent/events?doc=doc1", { headers: { "x-erga-login": "bob" } }), (t) =>
    joinBob1.push(JSON.parse(t))
  );

  await pa.bridgeMessage(b1, JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "B1", doc: "doc1" } satisfies FromBridge));
  check(pAdaDoc1.length === 1 && joinAda1.length === 1, "ada:doc1 notified");
  check(
    pAdaDoc2.length === 0 && joinAda2.length === 0 && pAdaNull.length === 0 && pBobDoc1.length === 0 && joinBob1.length === 0,
    "unrelated panels NOT notified"
  );

  // Concurrent notifyPanels across doc1 and doc2 on fresh user carol (uncached settings) do NOT collide on seqKey
  const bCarol: BridgeSocketEntry = {
    sockId: "s-carol",
    info: { login: "carol", grantId: "g1", label: "C", onlyDoc: null, origin: "https://erga.example" },
    send: () => {},
    close: () => {},
  };
  delayCfg = true;
  const pC1 = pa.bridgeMessage(bCarol, JSON.stringify({ type: "hello", id: "bc", agent: "claude", label: "C" } satisfies FromBridge));
  await Promise.resolve();
  check(releaseCfg.length >= 1, "carol panelState in flight");
  for (const r of releaseCfg) r();
  releaseCfg = [];
  delayCfg = false;
  await pC1;
  check(pCarol1.length === 1 && pCarol2.length === 1, "doc1 and doc2 seqKeys independent under global notify");

  const rEmpty = await pa.agentPrompt("ada", "https://erga.example", "  ", null, undefined, "doc1");
  check(!rEmpty.ok && rEmpty.reason === "say something", "exact empty reason");
  // A full replacement with quoted text can exceed the ordinary 4000-character page note.
  const words = '"'.repeat(2000);
  const context =
    "Watch Mode sent a possible message.\n" +
    JSON.stringify({ before: "b".repeat(600), added: words, removed: "r".repeat(600), after: "a".repeat(600) });
  const watched = await pa.agentPrompt("ada", "https://erga.example", words, context, undefined, "doc1");
  check(watched.ok && sentB1.at(-1)?.context === context, "the bridge receives the complete Watch Mode diff");
  const rFileOnly = await pa.agentPrompt(
    "ada",
    "https://erga.example",
    " ",
    "x".repeat(4500),
    [{ kind: "text", name: "a.txt", mimeType: "text/plain", data: "hi", size: 2 }],
    "doc1",
    "Ada",
    "u-1"
  );
  check(rFileOnly.ok, "empty text with file succeeds on bridge");
  const p1 = sentB1.at(-1)!;
  check(
    p1.type === "prompt" &&
      (p1.context as string).length === 4000 &&
      Array.isArray(p1.files) &&
      p1.id === "u-1" &&
      p1.docAddress === "/d/doc1",
    "bridge prompt payload with files/id/ctx"
  );
  check(
    pAdaDoc1.some(
      (m) =>
        m.type === "agent" &&
        (m.ev as { t?: string; id?: string; files?: unknown[] })?.t === "user" &&
        (m.ev as { id?: string }).id === "u-1" &&
        Array.isArray((m.ev as { files?: unknown[] }).files)
    ),
    "panel received user event with id & files"
  );
  check(
    pAdaDoc1.some(
      (m) => m.type === "agent" && (m.ev as { t?: string; busy?: boolean })?.t === "busy" && (m.ev as { busy?: boolean }).busy === true
    ),
    "panel received busy:true event"
  );
  await pa.bridgeMessage(b1, JSON.stringify({ type: "event", doc: "doc1", ev: { t: "text", delta: "ack" } } satisfies FromBridge));
  const countBeforeDup = sentB1.length;
  const rDup = await pa.agentPrompt("ada", "https://erga.example", "dup", null, undefined, "doc1", "Ada", "u-1");
  check(rDup.ok && sentB1.length === countBeforeDup, "duplicate u-1 ignored");
  const rDiffId = await pa.agentPrompt("ada", "https://erga.example", "second-id", null, undefined, "doc1", "Ada", "u-2");
  check(rDiffId.ok && sentB1.length === countBeforeDup + 1 && sentB1.at(-1)?.id === "u-2", "different id u-2 passes dedup");
  routeFail = true;
  const rNoOpt = await pa.agentPrompt("ada", "https://erga.example", "plain", null, undefined, "doc1", "Ada");
  routeFail = false;
  check(rNoOpt.ok && sentB1.length === countBeforeDup + 2, "no-id prompt sent");
  const p2 = sentB1.at(-1)!;
  check(
    p2.context === null && p2.docAddress === null && !("files" in p2) && !("id" in p2),
    "optional fields omitted and route reject gives null docAddress"
  );
  const lastUserEv = [...pAdaDoc1].reverse().find((m) => m.type === "agent" && (m.ev as { t?: string })?.t === "user")?.ev as Record<
    string,
    unknown
  >;
  check(!("files" in lastUserEv) && !("id" in lastUserEv), "userEv omits files and id when absent");

  const rBadLoc = await pa.agentControl("ada", "doc1", "model", "local:nope");
  check(!rBadLoc.ok && rBadLoc.reason === "that connected agent isn't available", "bad local choice exact reason");
  const cfgBeforeModel = cfgCallCount;
  const rSameLoc = await pa.agentControl("ada", "doc1", "model", "local:b1");
  check(rSameLoc.ok && (rSameLoc as { log?: unknown }).log === undefined, "selecting same local bridge omits log");
  check(cfgCallCount === cfgBeforeModel, "panelState default fresh=false uses cached settings");
  check(pAdaDoc1.at(-1)?.type === "model" && pAdaDoc1.at(-1)?.log === undefined, "same local panel event omits log");
  await pa.agentControl("ada", "doc1", "model", "sonnet");
  const rBackLoc = await pa.agentControl("ada", "doc1", "model", "local:b1");
  check(rBackLoc.ok && (rBackLoc as { log?: unknown }).log !== undefined, "switching back to local includes log");

  const rNoCallId = await pa.agentControl("ada", "doc1", "approve");
  check(!rNoCallId.ok && rNoCallId.reason === "missing call id", "missing call id exact reason");
  const rApprove = await pa.agentControl("ada", "doc1", "approve", "c1", "allow_once");
  check(rApprove.ok && sentB1.at(-1)?.approve === true && sentB1.at(-1)?.choice === "allow_once", "approve sends choice");
  const rDeny = await pa.agentControl("ada", "doc1", "deny", "c2");
  check(rDeny.ok && sentB1.at(-1)?.approve === false && !("choice" in sentB1.at(-1)!), "deny sends approve:false without choice");

  check((await pa.conversation("ada", "doc1")).items.length > 0, "active bridge log non-empty before control reset");
  const rCtrlReset = await pa.agentControl("ada", "doc1", "reset");
  check(
    rCtrlReset.ok && sentB1.at(-1)?.type === "reset" && (await pa.conversation("ada", "doc1")).items.length === 0,
    "agentControl reset clears active bridge"
  );

  routeHook = async () => {
    await pa.bridgeClosed("s-b1");
  };
  const rGoneDuringRoute = await pa.agentPrompt("ada", "https://erga.example", "race-gone", null, undefined, "doc1");
  check(!rGoneDuringRoute.ok && rGoneDuringRoute.reason === "B1 disconnected", "sendBridge missing sock returns false");
  await pa.bridgeMessage(b1, JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "B1", doc: "doc1" } satisfies FromBridge));

  const cleared = await pa.clearConversation("ada", "doc1");
  check(cleared.items.length === 0 && sentB1.at(-1)?.type === "reset", "active clearConversation resets");
  check(
    pAdaDoc1.some((m) => m.type === "agent" && (m.ev as { t?: string })?.t === "reset"),
    "active clearConversation emits agent reset"
  );

  await pa.bridgeMessage(b1, JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "B1", doc: "doc1" } satisfies FromBridge));
  throwSend = true;
  const rFailPrompt = await pa.agentPrompt("ada", "https://erga.example", "boom", null, undefined, "doc1");
  check(!rFailPrompt.ok && rFailPrompt.reason === "B1 disconnected", "failed prompt returns disconnected reason");
  check(
    pAdaDoc1.some((m) => m.type === "agent" && (m.ev as { t?: string })?.t === "error"),
    "failed prompt emits error event"
  );
  check(
    pAdaDoc1.some(
      (m) => m.type === "agent" && (m.ev as { t?: string; busy?: boolean })?.t === "busy" && (m.ev as { busy?: boolean }).busy === false
    ),
    "failed prompt emits busy:false"
  );
  const discCleared = await pa.clearConversation("ada", "doc1");
  check(discCleared.items.length >= 2, "clearConversation on disconnected bridge preserves log");

  throwSend = false;
  await pa.bridgeMessage(b1, JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "B1", doc: "doc1" } satisfies FromBridge));
  throwSend = true;
  const rFailApprove = await pa.agentControl("ada", "doc1", "approve", "c3");
  check(!rFailApprove.ok && rFailApprove.reason === "the connected agent disconnected", "failed approve exact reason");
  throwSend = false;

  const rDisNonLocal = await pa.disconnectAgent("ada", "doc1", "sonnet");
  const rDisMissing = await pa.disconnectAgent("ada", "doc1", "local:nope");
  check(!rDisNonLocal.ok && rDisNonLocal.reason === "that connected agent isn't there", "non-local dismiss reason");
  check(!rDisMissing.ok && rDisMissing.reason === "that connected agent isn't there", "missing local dismiss reason");

  const bOther: BridgeSocketEntry = {
    sockId: "s-bother",
    info: { login: "ada", grantId: "g1", label: "BO", onlyDoc: null, origin: "https://erga.example" },
    send: () => {},
    close: () => {},
  };
  await pa.bridgeMessage(
    bOther,
    JSON.stringify({ type: "hello", id: "b-other", agent: "claude", label: "BO", doc: "doc3", threadId: "t-bo" } satisfies FromBridge)
  );
  await pa.bridgeMessage(bOther, JSON.stringify({ type: "event", doc: "doc3", ev: { t: "busy", busy: true } } satisfies FromBridge));
  await pa.bridgeMessage(
    b1,
    JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "B1", threadId: "t-b1g" } satisfies FromBridge)
  );
  await pa.bridgeMessage(b1, JSON.stringify({ type: "event", doc: null, ev: { t: "busy", busy: true } } satisfies FromBridge));
  const doc2BeforeDis = pAdaDoc2.length;
  const nullBeforeDis = pAdaNull.length;
  const closedBefore = b1Closed;
  throwClose = true;
  const rDisLive = await pa.disconnectAgent("ada", "doc1", "local:b1");
  throwClose = false;
  check(rDisLive.ok && b1Closed === closedBefore + 1, "disconnectAgent closed live socket despite throw");
  check(sentB1.at(-1)?.type === "disconnect", "disconnectAgent sent disconnect message");
  check(
    chatsB.load(localScopeOf("ada", null, "b1", "t-b1g"))?.state.meta.busy === undefined,
    "disconnectAgent cleared global b1 null busy"
  );
  check(chatsB.load(localScopeOf("ada", "doc3", "b-other", "t-bo"))?.state.meta.busy === "1", "disconnectAgent left b-other busy intact");
  check(pAdaDoc2.length > doc2BeforeDis && pAdaNull.length > nullBeforeDis, "disconnectAgent notified all panels ['*']");
  check(pBobDoc1.length === 0, "disconnectAgent never notifies other user");
  await pa.disconnectAgent("ada", "doc3", "local:b-other");
  check(
    chatsB.load(localScopeOf("ada", "doc3", "b-other", "t-bo"))?.state.meta.busy === undefined,
    "disconnectAgent cleared b-other doc3 busy"
  );
  check(chatsB.load(localScopeOf("ada", null, "b-other", "t-bo")) === null, "disconnectAgent non-global did not create null log");

  leave1();
  leave2();
  leave3();
  return true;
}
