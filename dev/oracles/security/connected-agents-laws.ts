// Erga Oracle: Connected agents (the account menu's list of a person's agents, client/agent/connected-dialog.ts) shows
// and disconnects a person's own agents only. A fault here shows one person's agents, their machines and their
// documents' titles to another, or lets another cut them off; so the law runs the real routes (agents/person/routes.ts)
// over one real agent object (agents/person/sessions.ts) that holds two people's bridges, with the same bridge ids:
// each person must reach only their own. A share-link reader (signed out) has no menu item, and the API refuses them
// and an agent's token. A bridge that its person disconnected and that comes back by itself is refused: it stays off
// until the person connects it again (a hello that is not a reconnect).
//
// Survivors: none known.

import { Arbitrary, Effect, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import { agentApi } from "../../../agents/person/routes.ts";
import { PersonAgents } from "../../../agents/person/sessions.ts";
import type { BridgeSocketEntry } from "../../../agents/person/sockets.ts";
import type { FromBridge } from "../../../contracts/bridge/protocol.ts";
import { CurrentPlatform, toWeb } from "../../../server/http.ts";
import { accountHtml, accountOf } from "../../../server/pages/account-menu.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { objectSql } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { makeBridgePlatform } from "../agents/person-sessions-bridge-checks.ts";

const PEOPLE = ["ada", "bea"] as const;
const WHO = [...PEOPLE, "reader", "token"] as const;
const BRIDGES = ["b1", "b2"] as const;
type Person = (typeof PEOPLE)[number];
type Who = (typeof WHO)[number];
type Bridge = (typeof BRIDGES)[number];

/** Each bridge is on one document: d1 is ada's, d2 bea's. Only its owner may open it. */
const DOC_OF: Record<Bridge, string> = { b1: "d1", b2: "d2" };
const DOCS: Record<string, { owner: Person; title: string }> = {
  d1: { owner: "ada", title: "Ada's plan" },
  d2: { owner: "bea", title: "Bea's notes" },
};
const machineOf = (p: Person) => `Erga Bridge · ${p}-mac`;

const StepSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("connect"), owner: Schema.Literals(PEOPLE), bridge: Schema.Literals(BRIDGES), back: Schema.Boolean }),
  Schema.Struct({ op: Schema.Literal("list"), who: Schema.Literals(WHO) }),
  Schema.Struct({ op: Schema.Literal("disconnect"), who: Schema.Literals(WHO), bridge: Schema.Literals(BRIDGES) }),
  Schema.Struct({ op: Schema.Literal("corner"), who: Schema.Literals(WHO) }),
]);
const HistorySchema = Schema.Array(StepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(12));
type History = typeof HistorySchema.Type;

const SESSIONS: Record<Who, Session | null> = {
  ada: { login: "ada", name: "Ada Example", admin: false },
  bea: { login: "bea", name: "Bea Example", admin: false },
  reader: null,
  token: { login: "ada", name: "Ada Example", admin: false, agent: { id: "g-tok", label: "An agent" } } as Session,
};

/**
 * What each step shows: a connect, which bridges' sockets were told to stop or closed; a list, its status and rows; a
 * disconnect, its status and which sockets were told or closed; a corner, whether it has the item.
 */
const model = (h: History) => {
  const on: Record<Person, Set<Bridge>> = { ada: new Set(), bea: new Set() };
  const dismissed: Record<Person, Set<Bridge>> = { ada: new Set(), bea: new Set() };
  return h.map((s) => {
    if (s.op == "connect") {
      const at = `${s.owner}/${s.bridge}`;
      if (s.back && dismissed[s.owner].has(s.bridge)) return ["told", [`closed:${at}`, `told:${at}`]];
      // The same bridge again: its earlier socket is closed.
      const again = on[s.owner].has(s.bridge);
      dismissed[s.owner].delete(s.bridge);
      on[s.owner].add(s.bridge);
      return ["told", again ? [`closed:${at}`] : []];
    }
    if (s.op == "corner") return ["item", s.who == "ada" || s.who == "bea"];
    if (s.who == "reader") return [s.op, 401];
    if (s.who == "token") return [s.op, 403];
    const me = s.who;
    if (s.op == "list") {
      const rows = [...on[me]].sort().map((b) => `${b}|${machineOf(me)}|${DOCS[DOC_OF[b]]!.owner == me ? DOCS[DOC_OF[b]]!.title : "-"}`);
      return ["list", 200, rows];
    }
    if (!on[me].has(s.bridge)) return ["disconnect", 409, []];
    on[me].delete(s.bridge);
    dismissed[me].add(s.bridge);
    return ["disconnect", 200, [`closed:${me}/${s.bridge}`, `told:${me}/${s.bridge}`]];
  });
};

async function drive(h: History, observe: (checkpoint: string, value: unknown) => void) {
  const base = makeBridgePlatform();
  const directory = {
    ...(base as unknown as { directory: object }).directory,
    openAs: async (who: { login: string }, _owner: string, id: string) => {
      const d = DOCS[id];
      return d
        ? { doc: { id, owner: d.owner, slug: id, title: d.title }, role: d.owner == who.login ? "owner" : null, shares: false }
        : null;
    },
  };
  const pa = new PersonAgents({
    sql: objectSql(),
    platform: { ...base, directory } as unknown as Platform,
    sockets: { panels: () => [], bridges: () => [] },
  });
  let told: string[] = [];
  let socks = 0;
  const run = async (who: Who, method: string, path: string, body?: unknown) => {
    const headers = new Headers({ Origin: "https://erga.example" });
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const req = new Request(`https://erga.example${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const platform = { ...base, directory, sessionOf: async () => SESSIONS[who], personAgent: () => pa } as unknown as Platform;
    return toWeb(
      await Effect.runPromise(
        agentApi.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(req)),
          Effect.provideService(CurrentPlatform, platform)
        )
      )
    );
  };
  const out: unknown[] = [];
  for (const s of h) {
    told = [];
    if (s.op == "connect") {
      const at = `${s.owner}/${s.bridge}`;
      const entry: BridgeSocketEntry = {
        sockId: `s${++socks}`,
        info: { login: s.owner, grantId: `g-${s.owner}`, label: machineOf(s.owner), onlyDoc: null, origin: "https://erga.example" },
        send: (t) => {
          if (t.includes('"disconnect"')) told.push(`told:${at}`);
        },
        close: () => void told.push(`closed:${at}`),
      };
      const hello: FromBridge = {
        type: "hello",
        id: s.bridge,
        agent: "claude-code",
        label: `Claude Code (${s.bridge})`,
        doc: DOC_OF[s.bridge],
        ...(s.back ? { reconnect: true } : {}),
      };
      await pa.bridgeMessage(entry, JSON.stringify(hello));
      out.push(["told", told.sort()]);
    } else if (s.op == "corner") {
      const session = SESSIONS[s.who];
      out.push(["item", accountHtml(accountOf(session, false, false), "/").includes('href="#agents"')]);
    } else if (s.op == "list") {
      const r = await run(s.who, "GET", "/api/agent/connected");
      if (r.status != 200) out.push(["list", r.status]);
      else {
        const { agents } = (await r.json()) as { agents: { choice: string; machine: string | null; docs: { title: string | null }[] }[] };
        const rows = agents
          .map((a) => `${a.choice.replace(/^local:/, "")}|${a.machine}|${a.docs.map((d) => d.title ?? "-").join(",")}`)
          .sort();
        out.push(["list", 200, rows]);
      }
    } else {
      const r = await run(s.who, "POST", "/api/agent/disconnect", { model: `local:${s.bridge}` });
      out.push(r.status == 401 || r.status == 403 ? ["disconnect", r.status] : ["disconnect", r.status, told.sort()]);
    }
  }
  observe("answers", out);
}

const ada = (op: "list" | "corner") => ({ op, who: "ada" }) as const;

defineOracle<History>({
  id: "security.connected-agents",
  owns: ["agents/person/routes.ts", "server/pages/account-menu.ts"],
  law: {
    id: "security-connected-agents-are-their-persons",
    statement:
      "Connected agents lists a person's own agents only, with only the titles of documents they may open, and only that person may disconnect one; a share-link reader has no menu item, and the API refuses them and an agent's token. A disconnected agent that comes back by itself is refused until its person connects it again.",
    authority: "agents/person/routes.ts",
  },
  arbitrary: Arbitrary.schema(HistorySchema),
  states: ["cross-person-refused", "comes-back-refused", "reader-no-item"],
  histories: {
    fixedSeeds: [31, 32],
    runs: 12,
    fixed: [
      {
        name: "same-ids-two-people-bea-cannot-reach-adas",
        enters: ["cross-person-refused"],
        history: [
          { op: "connect", owner: "ada", bridge: "b1", back: false },
          { op: "connect", owner: "ada", bridge: "b2", back: false },
          { op: "connect", owner: "bea", bridge: "b2", back: false },
          { op: "list", who: "bea" },
          { op: "disconnect", who: "bea", bridge: "b1" },
          { op: "disconnect", who: "token", bridge: "b1" },
          { op: "disconnect", who: "reader", bridge: "b1" },
          { op: "list", who: "reader" },
          { op: "list", who: "token" },
          ada("list"),
          // Bea's own b2, beside Ada's b2: only Bea's socket is told and closed, and Ada's stays listed.
          { op: "disconnect", who: "bea", bridge: "b2" },
          ada("list"),
        ],
      },
      {
        name: "disconnected-stays-off-until-connected-again",
        enters: ["comes-back-refused"],
        history: [
          { op: "connect", owner: "ada", bridge: "b1", back: false },
          { op: "connect", owner: "bea", bridge: "b1", back: false },
          { op: "disconnect", who: "ada", bridge: "b1" },
          { op: "connect", owner: "ada", bridge: "b1", back: true },
          ada("list"),
          { op: "list", who: "bea" },
          { op: "disconnect", who: "ada", bridge: "b1" },
          { op: "connect", owner: "ada", bridge: "b1", back: false },
          ada("list"),
        ],
      },
      {
        name: "reader-has-no-menu-item",
        enters: ["reader-no-item"],
        history: [{ op: "corner", who: "reader" }, ada("corner"), { op: "corner", who: "token" }],
      },
    ],
  },
  model,
  reached: (h) => {
    const r = new Set<string>();
    const on: Record<string, boolean> = {};
    const dismissed: Record<string, boolean> = {};
    for (const s of h) {
      if (s.op == "connect") {
        const k = `${s.owner}/${s.bridge}`;
        if (s.back && dismissed[k]) r.add("comes-back-refused");
        else {
          on[k] = true;
          dismissed[k] = false;
        }
      } else if (s.op == "corner" && s.who == "reader") r.add("reader-no-item");
      else if (s.op == "disconnect" && (s.who == "ada" || s.who == "bea")) {
        const k = `${s.who}/${s.bridge}`;
        const other = `${s.who == "ada" ? "bea" : "ada"}/${s.bridge}`;
        if (!on[k] && on[other]) r.add("cross-person-refused");
        if (on[k]) {
          on[k] = false;
          dismissed[k] = true;
        }
      }
    }
    return r;
  },
  targets: [{ name: "real", kind: "real", drive }],
  check: (_h, trace, expected) => differs("answers", "answers", trace.find((t) => t.checkpoint == "answers")?.value, expected) ?? pass,
});
