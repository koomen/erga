// Each person's agent panel JSON API (/api/agent...), declared once as an Effect HttpApi.
// agents/person/routes.ts implements it; browser code (client/agent/person-agent.ts) imports its types only, so none
// of Effect lands in the browser bundle.
//
// Not here: the two WebSocket routes (/api/agent/events, /api/agent/bridge), which stay plain route rows in
// agents/person/routes.ts.

import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import type { Log } from "./agent-log.ts";
import { AGENT_SERVICE_KINDS } from "../../shared/agent-service.ts";
import { Audited, PANEL, SECRET } from "./routes.ts";

/** Drops undefined object properties recursively so any Log (e.g. ToolCall.args) encodes as valid JSON. */
function cleanJson(v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : cleanJson(x)));
  if (v && typeof v == "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) if (val !== undefined) out[k] = cleanJson(val);
    return out;
  }
  return v;
}

/** Encodes/decodes a Log cleanly as JSON, stripping any nested undefined properties on encode. */
const LogCodec = Schema.Record(Schema.String, Schema.Unknown).pipe(
  Schema.decodeTo(
    Schema.Any as unknown as Schema.Codec<Log>,
    SchemaTransformation.transform({
      decode: (raw) => raw as unknown as Log,
      encode: (log) => cleanJson(log) as Record<string, unknown>,
    })
  )
);

/** One option in the agent panel's menu: a connected local agent or an embedded model. */
export const AgentModelOption = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  group: Schema.Literals(["local", "embedded"]),
  key: Schema.optional(Schema.Literals(["own", "server"])),
  agent: Schema.optional(Schema.String),
  attached: Schema.optional(Schema.Boolean),
  disconnected: Schema.optional(Schema.Boolean),
});
export type AgentModelOption = typeof AgentModelOption.Type;

/** Model option returned by control endpoints (`modelState` omits `group` on reset/approve/deny). */
const ControlModelOption = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  group: Schema.optional(Schema.Literals(["local", "embedded"])),
  key: Schema.optional(Schema.Literals(["own", "server"])),
  agent: Schema.optional(Schema.String),
  attached: Schema.optional(Schema.Boolean),
  disconnected: Schema.optional(Schema.Boolean),
});

/** External agent service backing the sidebar pane when `embedded_agent` is `"service"`. */
export const AgentServiceConfig = Schema.Struct({
  kind: Schema.Literals(AGENT_SERVICE_KINDS),
  handle: Schema.optional(Schema.String),
  url: Schema.String,
  name: Schema.String,
  /** The signed-in person's verified addresses: the pane compares them with the account that the service knows. */
  emails: Schema.Array(Schema.String),
  /** The service's page that signs a person in and gives the service its access to their documents here; "": none. */
  connect: Schema.String,
});
export type AgentServiceConfig = typeof AgentServiceConfig.Type;

/** GET /api/agent answer: whether the agent is on, its active model/thread, menu options, and conversation log. */
export const AgentState = Schema.Struct({
  /** On a fresh check before retrying a refused message, the server's authenticated person. */
  person: Schema.optional(Schema.String),
  enabled: Schema.Boolean,
  reason: Schema.optional(Schema.String),
  model: Schema.optional(Schema.NullOr(Schema.String)),
  choice: Schema.optional(Schema.NullOr(Schema.String)),
  thread: Schema.optional(Schema.String),
  disconnected: Schema.optional(Schema.Boolean),
  /** The disconnected agent's bridge restarts for an update (it said so as it closed: BRIDGE_UPDATING). */
  updating: Schema.optional(Schema.Boolean),
  /** The agent takes a message into the turn that runs, and says so (POST /api/agent's `steer`); else one is refused. */
  steer: Schema.optional(Schema.Boolean),
  models: Schema.optional(Schema.Array(AgentModelOption)),
  log: Schema.optional(LogCodec),
  service: Schema.optional(AgentServiceConfig),
  logo: Schema.optional(Schema.String),
});
export type AgentState = typeof AgentState.Type;

/** POST /api/agent payload: a message, optional page context, attachments, tab message id, and editor context. */
export const PromptBody = Schema.Struct({
  /** A person retrying an ordinary send after sign-in. Never steer or follow a changed destination. */
  retry: Schema.optional(
    Schema.Struct({ thread: Schema.String, choice: Schema.NullOr(Schema.String), first: Schema.NullOr(Schema.Number) })
  ),
  text: Schema.optional(Schema.Unknown),
  context: Schema.optional(Schema.Unknown),
  files: Schema.optional(Schema.Unknown),
  id: Schema.optional(Schema.Unknown),
  page: Schema.optional(Schema.Unknown),
  /**
   * The pane's message while the agent works: into the turn that runs now, or refused (409), never held for the next;
   * with no answer from the agent in time, `unconfirmed` (it may still take it).
   */
  steer: Schema.optional(Schema.Boolean),
});
export type PromptBody = typeof PromptBody.Type;

/** POST /api/agent/model and POST /api/agent/disconnect payload. */
export const ModelBody = Schema.Struct({ model: Schema.optional(Schema.String) });
export type ModelBody = typeof ModelBody.Type;

/** POST /api/agent/approve and POST /api/agent/deny payload. */
export const AnswerBody = Schema.Struct({
  id: Schema.optional(Schema.String),
  choice: Schema.optional(Schema.String),
});
export type AnswerBody = typeof AnswerBody.Type;

/** POST /api/agent/keys payload: the person's own API key for a provider (a secret, set only on the page). */
export const KeyBody = Schema.Struct({
  name: Schema.optional(Schema.String),
  value: Schema.optional(Schema.String),
});
export type KeyBody = typeof KeyBody.Type;

/** A person's stored API key summary, never containing the key itself. */
export const PersonKeySchema = Schema.Struct({
  name: Schema.String,
  label: Schema.String,
  service: Schema.String,
  set: Schema.Boolean,
  last4: Schema.NullOr(Schema.String),
  updated: Schema.NullOr(Schema.Finite),
  unreadable: Schema.Boolean,
  canStore: Schema.Boolean,
});
export type PersonKey = typeof PersonKeySchema.Type;

export const ActionOk = Schema.Struct({ ok: Schema.Literal(true) });
/** POST /api/agent answer: sent; for a steer, the agent has it, or (`unconfirmed`) it didn't say so in time. */
export const PromptOk = Schema.Struct({ ok: Schema.Literal(true), unconfirmed: Schema.optional(Schema.Literal(true)) });
export const ControlOk = Schema.Struct({
  ok: Schema.Literal(true),
  enabled: Schema.optional(Schema.Boolean),
  reason: Schema.optional(Schema.String),
  model: Schema.optional(Schema.NullOr(Schema.String)),
  choice: Schema.optional(Schema.NullOr(Schema.String)),
  thread: Schema.optional(Schema.String),
  disconnected: Schema.optional(Schema.Boolean),
  steer: Schema.optional(Schema.Boolean),
  models: Schema.optional(Schema.Array(ControlModelOption)),
  log: Schema.optional(LogCodec),
});
export type ControlOk = typeof ControlOk.Type;

/** The panel action couldn't run in the current state (409): `{ ok: false, reason? }`. */
export const ActionConflict = Schema.Struct({
  ok: Schema.Literal(false),
  reason: Schema.optional(Schema.String),
}).pipe(HttpApiSchema.status(409));

/**
 * GET /api/agent/connected: the person's own agents (the account menu's Connected agents), connected or dropped and
 * kept on a thread, the newest first. Each document it is on, with its title and address while the person may open it.
 */
export const ConnectedAgents = Schema.Struct({
  agents: Schema.Array(
    Schema.Struct({
      choice: Schema.String,
      agent: Schema.String,
      label: Schema.String,
      machine: Schema.NullOr(Schema.String),
      online: Schema.Boolean,
      at: Schema.Finite,
      attached: Schema.Boolean,
      everyDoc: Schema.Boolean,
      docs: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.NullOr(Schema.String), href: Schema.NullOr(Schema.String) })),
    })
  ),
});
export type ConnectedAgents = typeof ConnectedAgents.Type;

export const ConversationResponse = Schema.Struct({ log: LogCodec });
export const ClearConversationResponse = Schema.Struct({ ok: Schema.Literal(true), log: LogCodec });
export const KeySavedResponse = Schema.Struct({ ok: Schema.Literal(true), key: PersonKeySchema });
export const KeyRefused = Schema.Struct({
  ok: Schema.Literal(false),
  error: Schema.String,
}).pipe(HttpApiSchema.status(400));

const docQuery = { doc: Schema.optional(Schema.String) };
const stateQuery = { doc: Schema.optional(Schema.String), fresh: Schema.optional(Schema.String) };
const PANEL_ROW = { domain: "none", exempt: PANEL } as const;

export const AgentApi = HttpApi.make("agent").add(
  HttpApiGroup.make("panel")
    .add(
      HttpApiEndpoint.get("state", "/api/agent", {
        query: stateQuery,
        success: AgentState,
      }).annotate(Audited, { action: "Your agent's panel", ...PANEL_ROW })
    )
    .add(
      HttpApiEndpoint.post("prompt", "/api/agent", {
        query: docQuery,
        payload: PromptBody,
        success: PromptOk,
        error: ActionConflict,
      }).annotate(Audited, { action: "A message to your agent", ...PANEL_ROW })
    )
    .add(
      HttpApiEndpoint.post("reset", "/api/agent/reset", {
        query: docQuery,
        success: ControlOk,
        error: ActionConflict,
      }).annotate(Audited, { action: "Start a new conversation with your agent", ...PANEL_ROW })
    )
    .add(
      HttpApiEndpoint.post("model", "/api/agent/model", {
        query: docQuery,
        payload: ModelBody,
        success: ControlOk,
        error: ActionConflict,
      }).annotate(Audited, { action: "Switch your agent's model", ...PANEL_ROW })
    )
    .add(
      HttpApiEndpoint.post("disconnect", "/api/agent/disconnect", {
        query: docQuery,
        payload: ModelBody,
        success: ControlOk,
        error: ActionConflict,
      }).annotate(Audited, { action: "Disconnect a connected agent", ...PANEL_ROW })
    )
    .add(
      HttpApiEndpoint.post("approve", "/api/agent/approve", {
        query: docQuery,
        payload: AnswerBody,
        success: ControlOk,
        error: ActionConflict,
      }).annotate(Audited, { action: "Approve a call your agent asks for", ...PANEL_ROW })
    )
    .add(
      HttpApiEndpoint.post("deny", "/api/agent/deny", {
        query: docQuery,
        payload: AnswerBody,
        success: ControlOk,
        error: ActionConflict,
      }).annotate(Audited, { action: "Deny a call your agent asks for", ...PANEL_ROW })
    )
    .add(
      HttpApiEndpoint.get("connected", "/api/agent/connected", { success: ConnectedAgents }).annotate(Audited, {
        action: "Your connected agents",
        ...PANEL_ROW,
      })
    )
    .add(
      HttpApiEndpoint.get("conversation", "/api/agent/conversation", {
        query: docQuery,
        success: ConversationResponse,
      }).annotate(Audited, { action: "Your agent's conversation, kept", ...PANEL_ROW })
    )
    .add(
      HttpApiEndpoint.delete("clearConversation", "/api/agent/conversation", {
        query: docQuery,
        success: ClearConversationResponse,
      }).annotate(Audited, { action: "A new conversation with your agent", ...PANEL_ROW })
    )
    .add(
      HttpApiEndpoint.post("saveKey", "/api/agent/keys", {
        payload: KeyBody,
        success: KeySavedResponse,
        error: KeyRefused,
      }).annotate(Audited, { action: "Add or replace your own API key (Settings, Agent)", domain: "none", exempt: SECRET })
    )
);
