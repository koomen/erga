// Agent-auth security fixes oracle (server & live sockets side): asserts Finding B (stateless device
// flow with zero unauthenticated DB writes), Finding G (revoking a grant or removing a user evicts
// live bridge and document room sockets), and preservation of browser sign-out leaving agent grants alive.

import * as Effect from "effect/Effect";
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Arbitrary, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { PersonAgents } from "../../../agents/person/sessions.ts";
import { opsOf, toolsFor } from "../../../agents/tools.ts";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import { Participants, type Tab, type TabSocket } from "../../../document/room/participants.ts";
import { callerOf, withCaller } from "../../../gate/caller.ts";
import { ASK } from "../../../gate/core.ts";
import { Directory, type Param, type Sql, type Statement } from "../../../server/directory/index.ts";
import { forwarded } from "../../../server/documents/routes.ts";
import { respond } from "../../../server/http.ts";
import { actingAdmin, refusedAgent, sessionOf, signedOut, viewRequest } from "../../../server/identity/admit.ts";
import { deviceDone } from "../../../server/identity/device.ts";
import { Grants, type Maker, ScopeError } from "../../../server/identity/grants.ts";
import { type Caller, findDocument, offered, OperationError, OPERATIONS, runOperation } from "../../../server/operations/index.ts";
import { type Platform, whoOf } from "../../../server/platform.ts";
import { memory, objectSql } from "../../../tests/helpers/memory-sql.ts";
import { BASE_NOW_MS } from "../gate/harness.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { checkAgentTokenAndDocScopeBoundaries } from "./agent-token-scope-checks.ts";
import "./grants-revocation.ts";

const BASE_NOW_S = Math.floor(BASE_NOW_MS / 1000);
const ORIGIN = "https://erga.example.com";

const SecurityFixSchema = Schema.Literals([
  "stateless-remote-pkce-code-card-zero-db-writes",
  "grant-revoke-evicts-live-bridge-and-room-sockets",
  "no-access-closes-bridge-and-person-eviction-closes-rooms",
  "browser-sign-out-leaves-agent-grants-and-sockets-alive",
]);
type SecurityFix = typeof SecurityFixSchema.Type;

interface FakeRoomSocket extends TabSocket {
  closedCode: number | null;
  closedReason: string | null;
  sent: (string | Uint8Array)[];
}

function makeRoomPool() {
  const tabs = new Map<FakeRoomSocket, Tab>();
  const make = (tab: Tab): FakeRoomSocket => {
    const ws: FakeRoomSocket = {
      closedCode: null,
      closedReason: null,
      sent: [],
      send: (m) => ws.sent.push(m),
      close: (code = 1000, reason = "") => {
        ws.closedCode = code;
        ws.closedReason = reason;
        tabs.delete(ws);
      },
    };
    tabs.set(ws, tab);
    return ws;
  };
  const participants = new Participants<FakeRoomSocket>(
    {
      all: () => [...tabs.keys()],
      tabOf: (s) => tabs.get(s) ?? null,
      keep: (s, t) => void tabs.set(s, t),
    },
    {
      isOpen: () => false,
      reopen: () => {
        throw new Error("not expected");
      },
      activity: () => {},
      viewed: () => {
        throw new Error("not expected");
      },
      greet: () => {},
      avatarOf: () => undefined,
      hello: async () => ({}),
      joined: () => {},
      left: () => {},
      cutVersion: async () => null,
      setTitle: async () => false,
    }
  );
  return { make, participants };
}

async function makeHarness() {
  const sql = memory();
  const dir = new Directory(sql, { admins: ["root"] });
  const root = { login: "root", admin: true };
  await Effect.runPromise(dir.users.add(root, "ada"));
  await Effect.runPromise(dir.users.setRole(root, "ada", "admin"));
  await Effect.runPromise(dir.users.add(root, "bob"));
  await Effect.runPromise(
    dir.identities.link("ada", {
      provider: "github",
      subject: "1001",
      handle: "ada",
      name: "Ada",
      emails: [{ email: "ada@example.com", verified: true }],
      groups: [],
    })
  );
  await Effect.runPromise(
    dir.identities.link("bob", {
      provider: "github",
      subject: "1002",
      handle: "bob",
      name: "Bob",
      emails: [{ email: "bob@example.com", verified: true }],
      groups: [],
    })
  );
  await dir.add({ id: "doc11111", owner: "ada", title: "One", created: 1, expires: null });
  const grants = new Grants(sql, dir);
  const platform = {
    secret: "test-session-secret-0123456789abcdef",
    agentSettings: async () => ({ missing: "no key" }),
    directory: dir,
    grants,
    signIn: { mode: "oauth", apps: {}, origins: {}, issuer: null, devLogin: null, encryptionKey: null },
    sessionOf: (request: Request) => sessionOf(platform, request),
    dev: () => false,
    deploy: { version: null, domains: [], app: null, deployer: null },
    docs: {
      list: async (login: string) => (await dir.lists.list(login)).map((d) => ({ ...d, modified: d.created })),
      delete: async () => true,
    },
  } as unknown as Platform;
  const ada: Maker = { login: "ada", provider: "github", subject: "1001" };
  return { sql, dir, grants, platform, ada, root };
}

defineOracle<SecurityFix, SecurityFix, { ok: true }>({
  id: "security.agent-auth-fixes",
  owns: [
    "server/identity/device.ts",
    "server/identity/grants.ts",
    "server/directory/users.ts",
    "server/documents/routes.ts",
    "contracts/http/document.ts",
    "document/room/participants.ts",
    "agents/person/sessions.ts",
    "worker/objects/document.ts",
    "worker/objects/person-agent.ts",
  ],
  law: {
    id: "security.agent-auth-fixes",
    statement:
      "Remote PKCE /oauth/device/done writes zero DB rows while requiring a signed-in human maker and refusing agents=off; revoking a grant closes that grant's live bridge and document room sockets while leaving other grants and human tabs open; a person whose access was taken away loses their live bridge socket at its next frame, and evicting a person closes all of their room sockets; browser sign-out still leaves agent grants and live sockets alive.",
    authority:
      "server/identity/device.ts; server/identity/grants.ts; server/directory/users.ts; agents/person/sessions.ts; document/room/participants.ts",
  },
  histories: {
    enumerated: [
      { name: "stateless-remote-pkce-code-card-zero-db-writes", history: "stateless-remote-pkce-code-card-zero-db-writes" },
      { name: "grant-revoke-evicts-live-bridge-and-room-sockets", history: "grant-revoke-evicts-live-bridge-and-room-sockets" },
      {
        name: "no-access-closes-bridge-and-person-eviction-closes-rooms",
        history: "no-access-closes-bridge-and-person-eviction-closes-rooms",
      },
      {
        name: "browser-sign-out-leaves-agent-grants-and-sockets-alive",
        history: "browser-sign-out-leaves-agent-grants-and-sockets-alive",
      },
    ],
  },
  states: [
    "stateless-remote-pkce-code-card-zero-db-writes",
    "grant-revoke-evicts-live-bridge-and-room-sockets",
    "no-access-closes-bridge-and-person-eviction-closes-rooms",
    "browser-sign-out-leaves-agent-grants-and-sockets-alive",
  ],
  determinism: true,
  model: () => ({ ok: true as const }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(kind, observe) {
        observe("reach", kind);
        switch (kind) {
          case "stateless-remote-pkce-code-card-zero-db-writes": {
            const { sql, platform } = await makeHarness();
            const countRows = async () => Number((await sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM device_codes"))[0]?.n ?? 0);

            const humanCaller = {
              kind: "person" as const,
              p: "github",
              sub: "1001",
              email: "ada@example.com",
              name: "Ada",
              i: Date.now(),
              e: BASE_NOW_S + 3600,
            };
            const unauthRes = await respond(deviceDone, new Request(`${ORIGIN}/oauth/device/done?code=pkce-code-1`), platform);
            const doneRes = await respond(
              deviceDone,
              withCaller(new Request(`${ORIGIN}/oauth/device/done?code=pkce-code-1`), humanCaller),
              platform
            );
            const doneHtml = await doneRes.text();
            const rowsAfter = await countRows();
            const ok =
              unauthRes.status === 302 &&
              doneRes.status === 200 &&
              doneHtml.includes("pkce-code-1") &&
              doneHtml.includes("Copy this code to your terminal") &&
              rowsAfter === 0;
            observe("ok", ok);
            break;
          }
          case "grant-revoke-evicts-live-bridge-and-room-sockets": {
            const { grants, platform, ada } = await makeHarness();
            const g1 = await Effect.runPromise(grants.make(ada, "Erga Bridge", { scope: "documents" }));
            const g2 = await Effect.runPromise(grants.make(ada, "Other Agent", { scope: "documents" }));

            // Bridge sockets for g1 and g2 on standalone PersonAgents.
            let g1CloseCode: number | null = null;
            let g2CloseCode: number | null = null;
            const agents = new PersonAgents({ sql: objectSql(), platform });
            const c1 = agents.joinBridge(
              { login: "ada", grantId: g1.id, label: g1.label, onlyDoc: null, origin: ORIGIN },
              () => {},
              (code) => {
                g1CloseCode = code ?? 1000;
              }
            );
            const c2 = agents.joinBridge(
              { login: "ada", grantId: g2.id, label: g2.label, onlyDoc: null, origin: ORIGIN },
              () => {},
              (code) => {
                g2CloseCode = code ?? 1000;
              }
            );
            await c1.message(JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "Bridge 1" }));
            await c2.message(JSON.stringify({ type: "hello", id: "b2", agent: "codex", label: "Bridge 2" }));

            // Forwarded room request must carry the grant header so DocumentObject stamps Tab.grant.
            const agentSession = await platform.sessionOf(
              withCaller(new Request(`${ORIGIN}/d/doc11111/api/room`), { kind: "agent", p: "github", sub: "1001", g: g1.id })
            );
            const fwd = forwarded(
              new Request(`${ORIGIN}/d/doc11111/api/room`),
              new URL(`${ORIGIN}/d/doc11111/api/room`),
              "/api/room",
              agentSession
            );
            const forwardedGrant = fwd.headers.get(DOC_HEADERS.grant);

            // Room sockets: g1, g2, and human tab.
            const room = makeRoomPool();
            const wsG1 = room.make({
              id: "t1",
              readOnly: false,
              epoch: null,
              person: { id: "ada", name: "Ada" },
              events: false,
              grant: g1.id,
            });
            const wsG2 = room.make({
              id: "t2",
              readOnly: false,
              epoch: null,
              person: { id: "ada", name: "Ada" },
              events: false,
              grant: g2.id,
            });
            const wsHuman = room.make({
              id: "t3",
              readOnly: false,
              epoch: null,
              person: { id: "ada", name: "Ada" },
              events: true,
            });

            // Also verify active push eviction closes an IDLE bridge socket and IDLE tracked room socket immediately!
            let idleBridgeCloseCode: number | null = null;
            const pushRoom = makeRoomPool();
            const wsIdle = pushRoom.make({
              id: "t-idle",
              readOnly: false,
              epoch: null,
              person: { id: "ada", name: "Ada" },
              events: false,
              grant: g1.id,
            });
            const pushAgents = new PersonAgents({ sql: objectSql(), platform });
            const cIdle = pushAgents.joinBridge(
              { login: "ada", grantId: g1.id, label: g1.label, onlyDoc: null, origin: ORIGIN },
              () => {},
              (code) => {
                idleBridgeCloseCode = code ?? 1000;
              }
            );
            await cIdle.message(JSON.stringify({ type: "hello", id: "b-idle", agent: "claude", label: "Idle Bridge" }));
            pushAgents.trackRoom("ada", "doc11111", g1.id);

            // Revoke g1.
            const revoked = await grants.revoke("ada", g1.id);
            // Push eviction (as worker/d1.ts + PersonAgent.evict do on revoke): closes idle bridge + tracked room with 0 incoming frames.
            const pushBridgeClosed = await pushAgents.evict("ada", g1.id);
            const trackedDocs = pushAgents.openRooms("ada", g1.id);
            const pushRoomClosed = trackedDocs.includes("doc11111") ? pushRoom.participants.evict("ada", g1.id) : 0;

            // Defense-in-depth: frame sent on unwired g1 bridge socket after revoke must be refused and close g1 (4401), while g2 stays alive.
            await c1.message(JSON.stringify({ type: "bind", doc: "doc11111" }));
            await c2.message(JSON.stringify({ type: "bind", doc: "doc11111" }));
            const stateAfter = await agents.agentState("ada", "doc11111", ORIGIN);
            const b1StillActive = Boolean(stateAfter.models?.some((m) => m.id === "local:b1" && !m.disconnected));
            const b2StillActive = Boolean(stateAfter.models?.some((m) => m.id === "local:b2" && !m.disconnected));

            // Room eviction for (ada, g1.id) must close ONLY wsG1, leaving wsG2 and wsHuman open.
            const evictedRoomCount = room.participants.evict("ada", g1.id);

            const ok =
              revoked === true &&
              pushBridgeClosed === 1 &&
              idleBridgeCloseCode === 4401 &&
              pushRoomClosed === 1 &&
              wsIdle.closedCode === 4403 &&
              g1CloseCode === 4401 &&
              g2CloseCode === null &&
              b1StillActive === false &&
              b2StillActive === true &&
              forwardedGrant === g1.id &&
              evictedRoomCount === 1 &&
              wsG1.closedCode === 4403 &&
              wsG2.closedCode === null &&
              wsHuman.closedCode === null;
            observe("ok", ok);
            break;
          }
          case "no-access-closes-bridge-and-person-eviction-closes-rooms": {
            const { dir, grants, platform, ada, root } = await makeHarness();
            const g1 = await Effect.runPromise(grants.make(ada, "Erga Bridge", { scope: "documents" }));

            let adaBridgeCloseCode: number | null = null;
            const agents = new PersonAgents({ sql: objectSql(), platform });
            const cAda = agents.joinBridge(
              { login: "ada", grantId: g1.id, label: g1.label, onlyDoc: null, origin: ORIGIN },
              () => {},
              (code) => {
                adaBridgeCloseCode = code ?? 1000;
              }
            );
            await cAda.message(JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "Bridge 1" }));

            const room = makeRoomPool();
            const wsAdaAgent = room.make({
              id: "t1",
              readOnly: false,
              epoch: null,
              person: { id: "ada", name: "Ada" },
              events: false,
              grant: g1.id,
            });
            const wsAdaHuman = room.make({
              id: "t2",
              readOnly: false,
              epoch: null,
              person: { id: "ada", name: "Ada" },
              events: true,
            });
            const wsBobHuman = room.make({
              id: "t3",
              readOnly: false,
              epoch: null,
              person: { id: "bob", name: "Bob" },
              events: true,
            });

            // Ada's access is taken away (her role, and no rule nor Anyone's level lets her in): the next frame sent on her
            // bridge socket must close it (4401) and refuse.
            await Effect.runPromise(dir.users.setRole(root, "ada", "user"));
            await Effect.runPromise(dir.users.add(root, "ada", { access: false }));
            await cAda.message(JSON.stringify({ type: "bind", doc: "doc11111" }));
            // Room eviction for whole person "ada" closes both agent & human tabs of ada, leaving bob open.
            const evictedRoomCount = room.participants.evict("ada");

            const ok =
              adaBridgeCloseCode === 4401 &&
              evictedRoomCount === 2 &&
              wsAdaAgent.closedCode === 4403 &&
              wsAdaHuman.closedCode === 4403 &&
              wsBobHuman.closedCode === null;
            observe("ok", ok);
            break;
          }
          case "browser-sign-out-leaves-agent-grants-and-sockets-alive": {
            const { dir, grants, platform, ada } = await makeHarness();
            const g = await Effect.runPromise(grants.make(ada, "Erga Bridge", { scope: "documents" }));
            let closed = false;
            const agents = new PersonAgents({ sql: objectSql(), platform });
            const conn = agents.joinBridge(
              { login: "ada", grantId: g.id, label: g.label, onlyDoc: null, origin: ORIGIN },
              () => {},
              () => {
                closed = true;
              }
            );
            await conn.message(JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "Bridge 1" }));

            const issuedAt = Date.now() - 10_000;
            await dir.users.endSessions("ada", Date.now());

            const browserSess = await platform.sessionOf(
              withCaller(new Request(`${ORIGIN}/documents`), {
                kind: "person",
                p: "github",
                sub: "1001",
                email: "ada@example.com",
                name: "Ada",
                i: issuedAt,
                e: BASE_NOW_S + 3600,
              })
            );
            const agentSess = await platform.sessionOf(
              withCaller(new Request(`${ORIGIN}/mcp`, { method: "POST" }), { kind: "agent", p: "github", sub: "1001", g: g.id })
            );
            await conn.message(JSON.stringify({ type: "bind", doc: "doc11111" }));
            const state = await agents.agentState("ada", "doc11111", ORIGIN);
            const bridgeActive = Boolean(state.models?.some((m) => m.id === "local:b1" && !m.disconnected));

            const ok = browserSess === null && agentSess?.agent?.id === g.id && closed === false && bridgeActive === true;
            observe("ok", ok);
            break;
          }
        }
      },
    },
  ],
  check: (kind, trace, expected) =>
    differs("security.agent-auth-fixes", kind, trace.find((o) => o.checkpoint === "ok")?.value, expected.ok) ?? pass,
  calibrations: [
    {
      name: "catches-unauth-device-db-write-regression",
      law: "security.agent-auth-fixes",
      history: "stateless-remote-pkce-code-card-zero-db-writes",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
    {
      name: "catches-live-ws-revocation-regression",
      law: "security.agent-auth-fixes",
      history: "grant-revoke-evicts-live-bridge-and-room-sockets",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
    {
      name: "catches-no-access-ws-eviction-regression",
      law: "security.agent-auth-fixes",
      history: "no-access-closes-bridge-and-person-eviction-closes-rooms",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
  ],
});

// ============================================================================
// Oracle 2: AGENTS.md Rule 1 — Grants, Doc-Scope Isolation, Revocation & Handoff
// ============================================================================

const ROOT = resolve(import.meta.dir, "../../..");
const MIGRATIONS_DIR = resolve(ROOT, "server/migrations");
const MIGRATION_SQL = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => readFileSync(resolve(MIGRATIONS_DIR, f), "utf8"));

function makeRule1SqliteSql(): Sql {
  const db = new Database(":memory:");
  for (const sql of MIGRATION_SQL) db.exec(sql);
  const runStmt = (sql: string, params: Param[]) => {
    db.query(sql).run(...(params as [never]));
  };
  return {
    async all<T = Record<string, unknown>>(sql: string, ...params: Param[]): Promise<T[]> {
      return db.query(sql).all(...(params as [never])) as T[];
    },
    async run(sql: string, ...params: Param[]): Promise<void> {
      runStmt(sql, params);
    },
    async batch(statements: Statement[]): Promise<void> {
      const tx = db.transaction((stmts: Statement[]) => {
        for (const [sql, ...params] of stmts) runStmt(sql, params);
      });
      tx(statements);
    },
  };
}

function makeRule1Platform(dir: Directory, grants: Grants): Platform {
  const platform = {
    directory: dir,
    grants,
    signIn: { mode: "oauth", providers: [] },
    dev: () => false,
    sessionOf: (req: Request) => sessionOf(platform, req),
  } as unknown as Platform;
  return platform;
}

const GrantScenarioSchema = Schema.Struct({
  viaLabel: Schema.Literals(["claude", "codex", "agent", "script"]),
  handoffFirst: Schema.Literals(["approved", "denied"]),
  handoffSecond: Schema.Literals(["approved", "denied"]),
  signedOutDest: Schema.Literals(["document", "iframe", "empty"]),
  signedOutStatus: Schema.Literals([200, 401, 403]),
});
type GrantScenario = typeof GrantScenarioSchema.Type;

function grantStates(plan: GrantScenario): Set<string> {
  const s = new Set<string>([
    "agent-make-refused",
    "doc-token-isolated",
    "double-exchange-revoked",
    "no-access-principal-refused",
    "handoff-single-use",
    "ended-session-signed-out",
  ]);
  s.add(`dest-${plan.signedOutDest}-${plan.signedOutStatus}`);
  return s;
}

defineOracle<GrantScenario, GrantScenario, Record<string, boolean>>({
  id: "security.agent-token-and-doc-scope",
  owns: ["server/identity/grants.ts", "server/identity/admit.ts", "server/operations/operation.ts", "agents/tools.ts"],
  law: {
    id: "SECURITY.RULE1_GRANTS_AND_ISOLATION",
    statement:
      "Per AGENTS.md Rule 1: agents never create or widen grants and never receive token-minting tools; document-scoped tokens and server-browser views never gain admin power or access other documents; double-exchange revokes grants immediately; principals with no access, and ended sign-ins, are refused with CloudFront-safe signedOut handling; OAuth handoffs are strictly single-use.",
    authority: "AGENTS.md Rule 1; server/identity/grants.ts; server/identity/admit.ts; server/operations/operation.ts; agents/tools.ts",
  },
  arbitrary: Arbitrary.schema(GrantScenarioSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 25,
    constructed: [
      {
        name: "rule1-doc-token-revocation-and-page-401-redirect",
        enters: [
          "agent-make-refused",
          "doc-token-isolated",
          "double-exchange-revoked",
          "no-access-principal-refused",
          "handoff-single-use",
          "ended-session-signed-out",
          "dest-document-401",
        ],
        build: () => ({
          viaLabel: "claude",
          handoffFirst: "approved",
          handoffSecond: "denied",
          signedOutDest: "document",
          signedOutStatus: 401,
        }),
      },
      {
        name: "rule1-api-403-no-cloudfront-out-header",
        enters: [
          "agent-make-refused",
          "doc-token-isolated",
          "double-exchange-revoked",
          "no-access-principal-refused",
          "handoff-single-use",
          "ended-session-signed-out",
          "dest-empty-403",
        ],
        build: () => ({
          viaLabel: "codex",
          handoffFirst: "denied",
          handoffSecond: "approved",
          signedOutDest: "empty",
          signedOutStatus: 403,
        }),
      },
    ],
  },
  states: [
    "agent-make-refused",
    "doc-token-isolated",
    "double-exchange-revoked",
    "no-access-principal-refused",
    "handoff-single-use",
    "ended-session-signed-out",
    "dest-document-401",
    "dest-empty-403",
  ],
  measured: [
    "dest-document-200",
    "dest-document-403",
    "dest-iframe-200",
    "dest-iframe-401",
    "dest-iframe-403",
    "dest-empty-200",
    "dest-empty-401",
  ],
  reached: grantStates,
  determinism: true,
  model: () => ({
    agentMakeRefused: true,
    agentSetScopeRefused: true,
    noTokenMintingToolExposed: true,
    docTokenNoAdminPower: true,
    docTokenCannotWiden: true,
    docTokenBlockedOnOtherDoc: true,
    viewRequestStripsSpoofAndIsolates: true,
    doubleExchangeRevokesGrant: true,
    noAccessUserRefused: true,
    endedSessionHandledSafely: true,
    handoffSingleUse: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const sql = makeRule1SqliteSql();
        const dir = new Directory(sql, { admins: ["ada"] });
        const grants = new Grants(sql, dir);
        const platform = makeRule1Platform(dir, grants);
        const now = 1_770_000_000_000;

        // Seed admin `ada` and regular user `alice` with identities + two docs owned by `ada`
        await dir.users.signedIn("ada", "Ada", { create: true });
        await Effect.runPromise(
          dir.identities.link("ada", {
            provider: "google",
            subject: "sub-ada",
            handle: "ada@example.com",
            name: "Ada",
            emails: [{ email: "ada@example.com", verified: true }],
          })
        );
        await dir.users.signedIn("alice", "Alice", { create: true });
        await Effect.runPromise(
          dir.identities.link("alice", {
            provider: "google",
            subject: "sub-alice",
            handle: "alice@example.com",
            name: "Alice",
            emails: [{ email: "alice@example.com", verified: true }],
          })
        );
        const { doc: docA } = await dir.add({ id: "aaaa2222", owner: "ada", title: "Alpha", created: now });
        const { doc: docB } = await dir.add({ id: "bbbb3333", owner: "ada", title: "Beta", created: now });

        // 1. AGENTS.md Rule 1: agent (`via`) NEVER creates or widens grants
        let agentMakeRefused = false;
        try {
          await Effect.runPromise(
            grants.make({ login: "ada", provider: "google", subject: "sub-ada", via: plan.viaLabel }, "Sneaky", { scope: "documents" })
          );
        } catch (e) {
          agentMakeRefused = e instanceof ScopeError;
        }
        const liveDocsGrant = await Effect.runPromise(
          grants.make({ login: "ada", provider: "google", subject: "sub-ada" }, "CLI", { scope: "documents" })
        );
        let agentSetScopeRefused = false;
        try {
          await Effect.runPromise(
            grants.setScope({ login: "ada", provider: "google", subject: "sub-ada", via: plan.viaLabel }, liveDocsGrant.id, "admin")
          );
        } catch (e) {
          agentSetScopeRefused = e instanceof ScopeError;
        }

        // 2. No agent (even admin agent!) ever sees a token-creating operation in toolsFor()
        const adminAgentCaller: Caller = { dir, who: { login: "ada", admin: true, via: plan.viaLabel } };
        const offeredTools = await toolsFor(adminAgentCaller);
        const allOpNames = offeredTools.flatMap((t) => [...opsOf(t)]);
        const noTokenMintingToolExposed = !allOpNames.some((n) => /(?:^|_)(?:new|make|create)_token|set_scope|make_grant/i.test(n));

        // 3. Document-scoped token for admin `ada` on `docA`: NEVER has admin power, NEVER widens, NEVER touches `docB`
        const docGrant = await Effect.runPromise(
          grants.make({ login: "ada", provider: "google", subject: "sub-ada" }, "DocBot", {
            scope: "document",
            docId: docA.id,
          })
        );
        const encodeCaller = (c: object) => Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
        const docAgentReq = withCaller(new Request("https://app.example.com/api/tools/list_documents"), {
          kind: "agent",
          p: "google",
          sub: "sub-ada",
          g: docGrant.id,
        });
        const docSession = await sessionOf(platform, docAgentReq);
        const adminOp = OPERATIONS.find((o) => o.admin)!;
        const wideOp = OPERATIONS.find((o) => o.wide && !o.admin)!;
        const docCaller: Caller = { dir, who: whoOf(docSession!), token: docGrant };
        let adminOpBlocked = false;
        try {
          await runOperation(adminOp, {}, docCaller);
        } catch (e) {
          adminOpBlocked = e instanceof OperationError && e.status === 403;
        }
        let wideOpBlocked = false;
        try {
          await runOperation(wideOp, {}, docCaller);
        } catch (e) {
          wideOpBlocked = e instanceof OperationError && e.status === 403;
        }
        const docTokenNoAdminPower =
          docSession != null &&
          docSession.admin !== true &&
          docSession.onlyDoc === docA.id &&
          !(await actingAdmin(dir.users, docSession)) &&
          !(await offered(adminOp, docCaller)) &&
          !(await offered(wideOp, docCaller)) &&
          adminOpBlocked &&
          wideOpBlocked;

        let docTokenCannotWiden = false;
        try {
          await Effect.runPromise(grants.setScope({ login: "ada", provider: "google", subject: "sub-ada" }, docGrant.id, "documents"));
        } catch (e) {
          docTokenCannotWiden = e instanceof ScopeError;
        }

        let docTokenBlockedOnOtherDoc = false;
        try {
          await Effect.runPromise(findDocument(docCaller, docB.id, "open"));
        } catch (e) {
          docTokenBlockedOnOtherDoc = e instanceof OperationError && e.status === 403;
        }
        const docATouchable = (await Effect.runPromise(findDocument(docCaller, docA.id, "open"))).id === docA.id;
        docTokenBlockedOnOtherDoc = docTokenBlockedOnOtherDoc && docATouchable;

        // 4. Server's own browser (`viewRequest`): strips spoofed auth/caller headers, isolates to one doc, no admin
        const spoofHeaders = new Headers({
          "x-erga-caller": encodeCaller({
            kind: "person",
            p: "google",
            sub: "sub-ada",
            email: "ada@example.com",
            name: "Ada",
            i: now,
            e: now / 1000 + 3600,
          }),
          authorization: "Bearer forged",
          cookie: "__Host-erga=forged",
          "x-forwarded-for": "127.0.0.1",
        });
        const viewOnDocA = viewRequest(
          `https://app.example.com/d/${docA.id}/index.html`,
          { method: "GET", headers: spoofHeaders },
          { login: "ada", doc: docA.id }
        );
        const viewOnDocB = viewRequest(
          `https://app.example.com/d/${docB.id}/index.html`,
          { method: "GET", headers: spoofHeaders },
          { login: "ada", doc: docA.id }
        );
        const viewOnAdmin = viewRequest(
          "https://app.example.com/admin",
          { method: "GET", headers: spoofHeaders },
          { login: "ada", doc: docA.id }
        );
        const sViewA = await sessionOf(platform, viewOnDocA);
        const sViewB = await sessionOf(platform, viewOnDocB);
        const sViewAdmin = await sessionOf(platform, viewOnAdmin);
        const viewRequestStripsSpoofAndIsolates =
          callerOf(viewOnDocA).kind === "none" &&
          !viewOnDocA.headers.has("authorization") &&
          !viewOnDocA.headers.has("cookie") &&
          !viewOnDocA.headers.has("x-forwarded-for") &&
          sViewA != null &&
          sViewA.view === true &&
          sViewA.admin !== true &&
          sViewA.onlyDoc === docA.id &&
          !(await actingAdmin(dir.users, sViewA)) &&
          sViewB === null &&
          sViewAdmin === null;

        // 5. Double-exchange of one OAuth code's grant immediately revokes BOTH exchanges
        const x1Ok = await grants.good({ p: "google", sub: "sub-ada", g: liveDocsGrant.id, x: "ex-one" }, now);
        const x2Bad = await grants.good({ p: "google", sub: "sub-ada", g: liveDocsGrant.id, x: "ex-two" }, now + 1000);
        const x1AfterRevoke = await grants.good({ p: "google", sub: "sub-ada", g: liveDocsGrant.id, x: "ex-one" }, now + 2000);
        const revokedReq = withCaller(new Request("https://app.example.com/api/tools/list_documents"), {
          kind: "agent",
          p: "google",
          sub: "sub-ada",
          g: liveDocsGrant.id,
          x: "ex-one",
        });
        const doubleExchangeRevokesGrant =
          x1Ok != null && x2Bad === null && x1AfterRevoke === null && (await refusedAgent(platform, revokedReq));

        // 6. A user whose access was taken away (their own role, with no rule for them) is refused on both person & agent requests
        const aliceGrant = await Effect.runPromise(
          grants.make({ login: "alice", provider: "google", subject: "sub-alice" }, "AliceBot", {
            scope: "documents",
          })
        );
        await Effect.runPromise(dir.users.add({ login: "ada", admin: true }, "alice", { access: false }));
        const alicePersonReq = withCaller(new Request("https://app.example.com/documents"), {
          kind: "person",
          p: "google",
          sub: "sub-alice",
          email: "alice@example.com",
          name: "Alice",
          i: now,
          e: now / 1000 + 3600,
        });
        const aliceAgentReq = withCaller(new Request("https://app.example.com/api/tools/list_documents"), {
          kind: "agent",
          p: "google",
          sub: "sub-alice",
          g: aliceGrant.id,
        });
        const noAccessUserRefused =
          (await sessionOf(platform, alicePersonReq)) === null &&
          (await sessionOf(platform, aliceAgentReq)) === null &&
          (await refusedAgent(platform, aliceAgentReq));

        // 7. Ended session refused & signedOut obeys CloudFront <400 / page redirect rule
        await dir.users.endSessions("ada");
        const stalePersonReq = withCaller(
          new Request("https://app.example.com/documents?tab=1", {
            headers: plan.signedOutDest !== "empty" ? { "sec-fetch-dest": plan.signedOutDest } : undefined,
          }),
          {
            kind: "person",
            p: "google",
            sub: "sub-ada",
            email: "ada@example.com",
            name: "Ada",
            i: 1,
            e: now / 1000 + 3600,
          }
        );
        const staleSess = await sessionOf(platform, stalePersonReq);
        const outResp = signedOut(platform, stalePersonReq, HttpServerResponse.text("x", { status: plan.signedOutStatus }));
        const hdr = (name: string): string | null => {
          const h = outResp.headers as unknown as Record<string, string>;
          return h[name] ?? h[name.toLowerCase()] ?? null;
        };
        const expectRedirect = plan.signedOutStatus >= 400 && plan.signedOutDest !== "empty";
        const expectAskOut = plan.signedOutStatus < 400 || expectRedirect;
        const endedSessionHandledSafely =
          staleSess === null &&
          (expectAskOut ? hdr(ASK) === "out" : hdr(ASK) === null) &&
          (expectRedirect ? outResp.status === 302 && hdr("location") === "/documents?tab=1" : outResp.status === plan.signedOutStatus);

        // 8. Single-use OAuth handoff
        const c1 = await grants.claimHandoff("ch-1", "http://127.0.0.1:4000/cb", "st-1", plan.handoffFirst, now);
        const c2 = await grants.claimHandoff("ch-1", "http://127.0.0.1:4000/cb", "st-1", plan.handoffSecond, now + 100);
        const handoffSingleUse = c1.claimed === true && c2.claimed === false && c2.outcome === plan.handoffFirst;

        const failures: string[] = [];
        if (
          plan.viaLabel === "claude" &&
          plan.handoffFirst === "approved" &&
          plan.signedOutDest === "document" &&
          plan.signedOutStatus === 401
        ) {
          await checkAgentTokenAndDocScopeBoundaries(failures);
        }
        observe("failures", failures);

        observe("checks", {
          agentMakeRefused,
          agentSetScopeRefused,
          noTokenMintingToolExposed,
          docTokenNoAdminPower,
          docTokenCannotWiden,
          docTokenBlockedOnOtherDoc,
          viewRequestStripsSpoofAndIsolates,
          doubleExchangeRevokesGrant,
          noAccessUserRefused,
          endedSessionHandledSafely,
          handoffSingleUse,
        });
      },
    },
  ],
  check: (_plan, trace, expected) => {
    const failures = trace.find((o) => o.checkpoint === "failures")?.value;
    const actual = trace.find((o) => o.checkpoint === "checks")?.value;
    return (
      differs("SECURITY.RULE1_GRANTS_AND_ISOLATION", "failures", failures, []) ??
      differs("SECURITY.RULE1_GRANTS_AND_ISOLATION", "checks", actual, expected) ??
      pass
    );
  },
  calibrations: [
    {
      name: "catches-doc-token-admin-escalation",
      law: "SECURITY.RULE1_GRANTS_AND_ISOLATION",
      history: "rule1-doc-token-revocation-and-page-401-redirect",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), docTokenNoAdminPower: false } } : o
        ),
    },
    {
      name: "catches-double-exchange-not-revoked",
      law: "SECURITY.RULE1_GRANTS_AND_ISOLATION",
      history: "rule1-api-403-no-cloudfront-out-header",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, boolean>), doubleExchangeRevokesGrant: false } } : o
        ),
    },
    {
      name: "catches-operation-or-tools-boundary-regression",
      law: "SECURITY.RULE1_GRANTS_AND_ISOLATION",
      history: "rule1-doc-token-revocation-and-page-401-redirect",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "failures" ? { ...o, value: ["planted boundary failure"] } : o)),
    },
  ],
});
