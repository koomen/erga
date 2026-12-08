// Agent-auth security fixes oracle (server & live sockets side): asserts Finding B (stateless device
// flow with zero unauthenticated DB writes), Finding G (revoking a grant or removing a user evicts
// live bridge and document room sockets), and preservation of browser sign-out leaving agent grants alive.

import { Schema } from "effect";
import { CALLER } from "../../../gate/core.ts";
import { writeCaller } from "../../../gate/mounts/web.ts";
import { webPort } from "../../../gate/port.ts";
import { PersonAgents } from "../../../agents/person/sessions.ts";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import { Participants, type Tab, type TabSocket } from "../../../document/room/participants.ts";
import { Directory } from "../../../server/directory/index.ts";
import { forwarded } from "../../../server/documents/routes.ts";
import { respond } from "../../../server/http.ts";
import { sessionOf } from "../../../server/identity/admit.ts";
import { deviceDone, devicePage, devicePoll, deviceStart } from "../../../server/identity/device.ts";
import { Grants, type Maker } from "../../../server/identity/grants.ts";
import type { Platform } from "../../../server/platform.ts";
import { memory, objectSql } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { BASE_NOW_MS } from "../gate/harness.ts";

const BASE_NOW_S = Math.floor(BASE_NOW_MS / 1000);
const ORIGIN = "https://erga.example.com";
const CHALLENGE = "A".repeat(43);

const SecurityFixSchema = Schema.Literals([
  "stateless-device-flow-no-unauth-db-writes",
  "grant-revoke-evicts-live-bridge-and-room-sockets",
  "user-remove-evicts-all-bridge-and-room-sockets",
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
  await dir.users.add(root, "ada");
  await dir.users.setRole(root, "ada", "admin");
  await dir.users.add(root, "bob");
  await dir.identities.link("ada", {
    provider: "github",
    subject: "1001",
    handle: "ada",
    name: "Ada",
    emails: [{ email: "ada@example.com", verified: true }],
    groups: [],
  });
  await dir.identities.link("bob", {
    provider: "github",
    subject: "1002",
    handle: "bob",
    name: "Bob",
    emails: [{ email: "bob@example.com", verified: true }],
    groups: [],
  });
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
      "Unauthenticated device flow start and poll write zero rows to device_codes (rows are written only when a signed-in person approves or denies); revoking a grant closes that grant's live bridge and document room sockets while leaving other grants and human tabs open; removing a user closes all of their live bridge and room sockets; browser sign-out still leaves agent grants and live sockets alive.",
    authority:
      "server/identity/device.ts; server/identity/grants.ts; server/directory/users.ts; agents/person/sessions.ts; document/room/participants.ts",
  },
  histories: {
    enumerated: [
      { name: "stateless-device-flow-no-unauth-db-writes", history: "stateless-device-flow-no-unauth-db-writes" },
      { name: "grant-revoke-evicts-live-bridge-and-room-sockets", history: "grant-revoke-evicts-live-bridge-and-room-sockets" },
      { name: "user-remove-evicts-all-bridge-and-room-sockets", history: "user-remove-evicts-all-bridge-and-room-sockets" },
      {
        name: "browser-sign-out-leaves-agent-grants-and-sockets-alive",
        history: "browser-sign-out-leaves-agent-grants-and-sockets-alive",
      },
    ],
  },
  states: [
    "stateless-device-flow-no-unauth-db-writes",
    "grant-revoke-evicts-live-bridge-and-room-sockets",
    "user-remove-evicts-all-bridge-and-room-sockets",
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
          case "stateless-device-flow-no-unauth-db-writes": {
            const { sql, platform } = await makeHarness();
            const countRows = async () => Number((await sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM device_codes"))[0]?.n ?? 0);

            // 1. Unauthenticated POST /oauth/device_authorization must write ZERO rows.
            const startRes = await respond(
              deviceStart,
              new Request(`${ORIGIN}/oauth/device_authorization`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ client_id: "Erga-Bridge.abc", code_challenge: CHALLENGE, code_challenge_method: "S256" }),
              }),
              platform
            );
            const started = (await startRes.json()) as {
              device_code: string;
              user_code: string;
              verification_uri_complete: string;
            };
            const rowsAfterStart = await countRows();

            // 2. Unauthenticated poll (valid pending + forged) must write ZERO rows.
            const pollPending = await respond(
              devicePoll,
              new Request(`${ORIGIN}/oauth/device_authorization/poll`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ device_code: started.device_code, client_id: "Erga-Bridge.abc" }),
              }),
              platform
            );
            const pollPendingJson = (await pollPending.json()) as { error?: string };
            const pollBad = await respond(
              devicePoll,
              new Request(`${ORIGIN}/oauth/device_authorization/poll`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ device_code: "forged-device-code", client_id: "Erga-Bridge.abc" }),
              }),
              platform
            );
            // 2b. verification_uri_complete's signed verify token must NOT work as device_code to poll.
            const verifyParam = new URL(started.verification_uri_complete).searchParams.get("code") ?? "";
            const pollWithVerify = await respond(
              devicePoll,
              new Request(`${ORIGIN}/oauth/device_authorization/poll`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ device_code: verifyParam, client_id: "Erga-Bridge.abc" }),
              }),
              platform
            );
            const rowsAfterPoll = await countRows();

            // 3. Signed-in human opens verification_uri_complete: still ZERO rows until approve/deny.
            const humanHeader = {
              [CALLER]: writeCaller(
                { kind: "person", p: "github", sub: "1001", email: "ada@example.com", name: "Ada", i: Date.now(), e: BASE_NOW_S + 3600 },
                webPort
              ),
            };
            const pageRes = await respond(devicePage, new Request(started.verification_uri_complete, { headers: humanHeader }), platform);
            const pageHtml = await pageRes.text();
            const rowsAfterPage = await countRows();

            // Extract approve state from form action=/oauth/authorize?...state=...
            const actionMatch = /action="([^"]+)"/.exec(pageHtml);
            const actionUrl = actionMatch ? new URL(actionMatch[1]!.replace(/&amp;/g, "&"), ORIGIN) : null;
            const approveState = actionUrl?.searchParams.get("state") ?? "";

            // 4. Signed-in human completes approval at /oauth/device/done -> NOW writes 1 row.
            const doneRes = await respond(
              deviceDone,
              new Request(`${ORIGIN}/oauth/device/done?state=${encodeURIComponent(approveState)}&code=gate-code-1`, {
                headers: humanHeader,
              }),
              platform
            );
            const rowsAfterApprove = await countRows();

            // 5. Client polls once -> receives code; second poll fails (one-time).
            const pollApproved = await respond(
              devicePoll,
              new Request(`${ORIGIN}/oauth/device_authorization/poll`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ device_code: started.device_code, client_id: "Erga-Bridge.abc" }),
              }),
              platform
            );
            const pollApprovedJson = (await pollApproved.json()) as { code?: string };
            const pollAgain = await respond(
              devicePoll,
              new Request(`${ORIGIN}/oauth/device_authorization/poll`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ device_code: started.device_code, client_id: "Erga-Bridge.abc" }),
              }),
              platform
            );

            const ok =
              startRes.status === 200 &&
              rowsAfterStart === 0 &&
              pollPending.status === 400 &&
              pollPendingJson.error === "authorization_pending" &&
              pollBad.status === 400 &&
              pollWithVerify.status === 400 &&
              rowsAfterPoll === 0 &&
              pageRes.status === 200 &&
              pageHtml.includes(started.user_code) &&
              rowsAfterPage === 0 &&
              approveState.length > 0 &&
              doneRes.status === 200 &&
              rowsAfterApprove === 1 &&
              pollApproved.status === 200 &&
              pollApprovedJson.code === "gate-code-1" &&
              pollAgain.status === 400;
            observe("ok", ok);
            break;
          }
          case "grant-revoke-evicts-live-bridge-and-room-sockets": {
            const { grants, platform, ada } = await makeHarness();
            const g1 = await grants.make(ada, "Erga Bridge", { scope: "documents" });
            const g2 = await grants.make(ada, "Other Agent", { scope: "documents" });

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
              new Request(`${ORIGIN}/d/doc11111/api/room`, {
                headers: { [CALLER]: writeCaller({ kind: "agent", p: "github", sub: "1001", g: g1.id }, webPort) },
              })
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
          case "user-remove-evicts-all-bridge-and-room-sockets": {
            const { dir, grants, platform, ada, root } = await makeHarness();
            const g1 = await grants.make(ada, "Erga Bridge", { scope: "documents" });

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

            // Wire userRemoved hook (as worker/d1.ts does) to verify automatic idle eviction on dir.users.remove().
            let hookCalledFor: string | null = null;
            dir.users.userRemoved = async (login) => {
              hookCalledFor = login;
            };

            // Remove ada.
            await dir.users.remove(root, "ada");

            // Frame sent on ada's bridge socket after removal must close it (4401) and refuse.
            await cAda.message(JSON.stringify({ type: "bind", doc: "doc11111" }));
            // Room eviction for whole person "ada" closes both agent & human tabs of ada, leaving bob open.
            const evictedRoomCount = room.participants.evict("ada");

            const ok =
              hookCalledFor === "ada" &&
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
            const g = await grants.make(ada, "Erga Bridge", { scope: "documents" });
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
              new Request(`${ORIGIN}/documents`, {
                headers: {
                  [CALLER]: writeCaller(
                    { kind: "person", p: "github", sub: "1001", email: "ada@example.com", name: "Ada", i: issuedAt, e: BASE_NOW_S + 3600 },
                    webPort
                  ),
                },
              })
            );
            const agentSess = await platform.sessionOf(
              new Request(`${ORIGIN}/mcp`, {
                method: "POST",
                headers: { [CALLER]: writeCaller({ kind: "agent", p: "github", sub: "1001", g: g.id }, webPort) },
              })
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
      history: "stateless-device-flow-no-unauth-db-writes",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
    {
      name: "catches-live-ws-revocation-regression",
      law: "security.agent-auth-fixes",
      history: "grant-revoke-evicts-live-bridge-and-room-sockets",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
    {
      name: "catches-user-remove-ws-eviction-regression",
      law: "security.agent-auth-fixes",
      history: "user-remove-evicts-all-bridge-and-room-sockets",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "ok" ? { ...o, value: false } : o)),
    },
  ],
});
