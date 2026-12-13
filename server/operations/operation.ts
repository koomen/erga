// An operation: one thing a person can do on the server, defined once, with its
// arguments' Schema, its checks and its answer. The front end calls it over
// POST /api/tools/<name> (server/api.ts) with the person's session; every agent
// calls the same operation as a tool, as its person (agents/tools.ts): the
// embedded agents in-process, an outside agent over the same HTTP, REST or MCP.
//
// Who calls is a Caller: the person (Who), and how they act (in person, or `via`
// one of their agents). Admin power (Who.admin) comes with a person's own
// session and an admin-scope token, and with an admin's own agent (agents/person/);
// never with a document token. An operation marked `admin` is only
// for a caller with it, and the directory checks again on every call
// (Users.mustAdmin).
//
// A refusal is a failure in the type. An operation's `run` is an Effect, and its first line names the kinds it can
// refuse with (an operation still under `legacy` has all of them, until its code has them in its types). `Refusal` is
// every kind there is, and `worded` gives each one its words and its status. A new kind fails the typecheck at the
// operation that refuses with it, then here: so none reaches a person as "The tool failed".

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientError } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api as DocumentApi, BadRequest, DOC_HEADERS, NoSuchOperation, OperationFailed } from "../../contracts/http/document.ts";
import {
  ConfigError,
  CredentialError,
  type Directory,
  type DocRow,
  ID,
  linkToken,
  LOCKED,
  NotAllowed,
  NotFound,
  OWNER,
  roleMay,
  type Action,
  type Route,
  type Who,
} from "../directory/index.ts";
import { AuthError, type AuthOps, type Grant } from "../identity/index.ts";
import { forgetDecisions, forwardedAs } from "../documents/index.ts";
import { DocumentBehind, type Platform } from "../platform.ts";
import { SHARED_DOCUMENT } from "../pages/index.ts";
import {
  ANY_DOCUMENT,
  DOCUMENT,
  LOGIN,
  str,
  type ToolContent,
  type ToolName,
  type ToolResult,
  type ToolSpec,
} from "../../contracts/tools/index.ts";
import type { Act } from "../../shared/attribution.ts";
import type { Role } from "../../document/model/access.ts";
import { HOME_OWNER, HOME_SLUG, nameOf } from "../../document/model/names.ts";

/**
 * An operation's failure, worded for a person or an agent to act on; `status` is the HTTP status the API answers;
 * `offer`: a page's button that does it another way (NotAllowed's).
 */
export class OperationError extends Schema.TaggedError<OperationError>()("OperationError", {
  message: Schema.String,
  status: Schema.Int,
  offer: Schema.optionalKey(Schema.String),
}) {}

/** Every kind of refusal an operation can give. A new kind goes here, and into `worded`. */
const KINDS = [OperationError, NotFound, NotAllowed, ConfigError, CredentialError, AuthError, DocumentBehind] as const;
export type Refusal = InstanceType<(typeof KINDS)[number]>;

/** A refusal as every caller hears it: its own words and status. One case for each kind: the typecheck fails here on a new one. */
export function worded(e: Refusal): OperationError {
  switch (e._tag) {
    case "OperationError":
      return e;
    case "NotAllowed":
      return new OperationError({ message: e.message, status: e.status, ...(e.offer ? { offer: e.offer } : {}) });
    case "NotFound":
    case "ConfigError":
    case "CredentialError":
    case "AuthError":
    // (A document open since before a deploy, or reset by one: DocumentReset is one too. worker/objects/document-stub.ts.)
    case "DocumentBehind":
      return new OperationError({ message: e.message, status: e.status });
    default:
      return e satisfies never;
  }
}

/** An operation's arguments, as they came. */
export type Args = Record<string, unknown>;

/** An operation's answer: text, JSON, or content items. */
export type Answer = string | object | ToolContent[];

/**
 * Code that still throws its refusals, as an Effect that fails with them; any other throw is a defect, as it was.
 * Only until the code under it has its refusals in its type: then this goes.
 */
export const legacy =
  <Args extends unknown[], A>(f: (...args: Args) => Promise<A>) =>
  (...args: Args): Effect.Effect<A, Refusal> =>
    Effect.tryPromise({
      try: () => f(...args),
      catch: (e) => {
        if (KINDS.some((kind) => e instanceof kind)) return e as Refusal;
        throw e;
      },
    });

/** Who calls an operation, and what it runs with. */
export interface Caller {
  readonly dir: Directory;
  readonly who: Who;
  /** The person's name, for a request to a document's host. */
  readonly name?: string;
  /** The document open on the person's page, as their own agent's message said (agents/person/): the default for a `document` argument. */
  readonly here?: string;
  /**
   * What the person's editor said of the open page with their last message to their own agent (agents/person/), as
   * it came: send_feedback keeps it as the feedback's context (shared/feedback-context.ts).
   */
  readonly page?: unknown;
  /** The server's origin, for URLs in answers (else addresses only). */
  readonly origin?: string;
  /** The platform: for the operations on documents, their files and the person's tokens. */
  readonly platform?: Platform;
  /** Sign-in's settings, where the server has them: for the sign-in operations. */
  readonly auth?: AuthOps;
  /** An outside agent's grant, when it calls with a token. */
  readonly token?: Grant;
  /** A person's own agent hears each document its tools ran in (callDocument), to say when its turn is done there. */
  readonly ranIn?: (doc: Route) => void;
  /** The id of the turn that a person's own agent is in: each document names the turn's changes by it. */
  readonly turn?: string;
}

/** One operation, for the front end and every agent alike (its wire contract lives in contracts/tools/). */
export interface Operation extends ToolSpec {
  /** Why nobody may use it now (a setting turned it off), or null. Blocked admin actions stay listed. */
  readonly off?: (caller: Caller) => Promise<string | null>;
  /**
   * What the person's own agent must have approved before it runs this call, in words for their panel ("Delete
   * /ada/notes for good"); null for a call that needs no approval. The agent's run stops at such a call until the
   * person clicks Approve there (agents/turn.ts, asking). The pages and outside agents with a token run it at once.
   */
  readonly asks?: (args: Record<string, unknown>) => string | null;
  /** Check action-specific fields and resolve names for display only. */
  readonly beforeAsk?: (args: Record<string, unknown>, caller: Caller) => Promise<Record<string, unknown>>;
  /** Its answer, or the refusal to act on: each kind it can give is in its type. */
  run(args: Record<string, unknown>, caller: Caller): Effect.Effect<Answer, Refusal>;
}

/** An operation held to its contract (contracts/tools/, by its name): its answer is the one that the contract writes. */
type Contracted<Name extends ToolName> = Operation & {
  readonly name: Name;
  run(args: Record<string, unknown>, caller: Caller): Effect.Effect<ToolResult<Name>, Refusal>;
};

/**
 * A group's operations, each held to its contract: the typecheck fails at the answer that is not its contract's, and
 * at an operation whose own type is lost (one written as a plain Operation: its name is any text).
 */
export const byContract = <const Names extends readonly ToolName[]>(
  ops: { readonly [At in keyof Names]: Contracted<Names[At]> }
): Operation[] => [...ops];

/**
 * Whether `caller` may use `op` at all: admin power for an admin one, a reach beyond one document for a wide one, and
 * never one that a setting turned off.
 */
export async function offered(op: Pick<Operation, "admin" | "wide" | "off">, caller: Caller): Promise<boolean> {
  if (op.wide && caller.who.onlyDoc != null) return false;
  // (The admin's check first: what turns an admin's operation off is asked only for an admin.)
  if (op.admin && !(await caller.dir.users.actsAsAdmin(caller.who))) return false;
  return !(await op.off?.(caller));
}

/** Runs one, as `caller`: its answer, or its refusal as an OperationError (`worded`). Any other failure is a defect. */
export function runOperation(op: Operation, args: Record<string, unknown>, caller: Caller): Promise<Answer> {
  const answer: Effect.Effect<Answer, OperationError> = Effect.gen(function* () {
    if (op.admin && !(yield* Effect.promise(() => caller.dir.users.actsAsAdmin(caller.who))))
      return yield* new OperationError({
        message: (yield* Effect.promise(() => caller.dir.users.isAdmin(caller.who)))
          ? caller.token
            ? `${op.name} needs an admin token: ${LOCKED}`
            : caller.who.via
              ? `${op.name} is an admin's, and your agent here has no admin power: ask on the admin pages (/admin).`
              : LOCKED
          : `${op.name} is for the server's admins only, and ${caller.who.login} isn't one.`,
        status: 403,
      });
    if (op.wide && caller.who.onlyDoc != null)
      return yield* new OperationError({
        message: `${op.name} isn't for a document token: it reaches one document only. Make a token with the documents scope in Settings.`,
        status: 403,
      });
    const off = yield* Effect.promise(async () => op.off?.(caller));
    if (off) return yield* new OperationError({ message: off, status: 403 });
    return yield* op.run(args, caller);
  }).pipe(Effect.mapError(worded));
  return Effect.runPromise(answer);
}

// ---------------------------------------------------------------- what the operations share

export { ANY_DOCUMENT, DOCUMENT, LOGIN, str };

/** A value the agent gave, as the person reads it in the question their panel asks (an operation's `asks`). */
export const said = (v: unknown) => (typeof v == "string" ? v : (JSON.stringify(v) ?? "(none)")).slice(0, 200);

export const iso = (t: number | null | undefined) => (t ? new Date(t).toISOString() : null);

/** Monotonic pagination limit: finite integer clamped to [1, max], falling back when omitted or non-finite. */
export function pageLimit(raw: unknown, fallback: number, max?: number): number {
  const n = raw != null && raw !== "" ? Number(raw) : Number.NaN;
  const clamped = Number.isFinite(n) ? Math.max(Math.floor(n), 1) : fallback;
  return max != null ? Math.min(clamped, max) : clamped;
}

/** Extracts the pathname from a URL or strips query/hash from a relative document reference. */
function refPath(raw: string): string {
  const s = raw.trim();
  try {
    return new URL(s).pathname;
  } catch {
    return s.replace(/[?#].*$/, "");
  }
}

const noPlatform = () => new OperationError({ message: "That isn't reachable from here.", status: 501 });

/** The platform, for the operations that need it. */
export const platformOf = (caller: Caller): Effect.Effect<Platform, OperationError> =>
  caller.platform ? Effect.succeed(caller.platform) : Effect.fail(noPlatform());

/** How an agent uses a shared part (shared.ts): the parts' list says it, and so does each refusal. */
export const SHARED_HOW =
  "Link a part at its address: it always gives the newest version. To change a part, or to keep one version, copy it into the document (edit op cp, with to_document) and link the copy by its relative path. Sizes are in bytes: copy an engine of many MB only when your user asks.";

/** What every tool but ls, read, grep and cp answers for the shared parts. */
export const SHARED_READ_ONLY = `${SHARED_DOCUMENT} is Erga's shared parts, which nobody can change, and it is no page. read (ops ls, read, grep) reads it. ${SHARED_HOW}`;

/** Whether a caller names the shared parts as the document (/erga/shared, or that address's URL: shared.ts). */
export function isSharedDocument(ref: unknown): boolean {
  if (typeof ref != "string") return false;
  return `/${refPath(ref).split("/").filter(Boolean).join("/")}` == SHARED_DOCUMENT;
}

/**
 * The document a caller names (an address, a URL, an id, or one of the person's slugs; nothing for the one open on the
 * page of the person's own agent), the caller's role on it, and whether they may share it (`shares`: mayShare).
 */
const named = Effect.fnUntraced(function* (
  caller: Caller,
  ref: unknown
): Effect.fn.Return<{ doc: DocRow; role: Role | null; shares: boolean }, OperationError> {
  const { dir, who } = caller;
  if (isSharedDocument(ref)) return yield* new OperationError({ message: SHARED_READ_ONLY, status: 403 });
  if ((ref == null || ref === "") && caller.here) ref = caller.here;
  if (typeof ref != "string" || !ref.trim())
    return yield* new OperationError({ message: "Name the document: its address (/<owner>/<slug>), URL or id.", status: 400 });
  // A share link (/s/#<token>): the caller opens it, and holds it from now (Directory.openLink). No answer repeats it,
  // nor anything else under /s (linkToken).
  const link = linkToken(ref, caller.origin);
  if (link != null) {
    const found = yield* Effect.promise(async () => {
      const doc = link && who.onlyDoc == null ? await dir.openLink(who, link) : null;
      return doc && (await dir.openAs(who, "d", doc.id));
    });
    if (!found)
      return yield* new OperationError({
        message: "That share link doesn't work: it was reset or turned off, or it isn't whole.",
        status: 404,
      });
    yield* Effect.promise(() =>
      forgetDecisions(found.doc.id, caller.platform, { origin: caller.origin, address: nameOf(found.doc).address, who })
    );
    return found;
  }
  const parts = refPath(ref).split("/").filter(Boolean);
  // The document and the caller's role on it, in one query.
  const byId = (id: string) => (ID.test(id) ? dir.openAs(who, "d", id) : null);
  const at = (owner: string, segment: string) => (OWNER.test(owner) ? dir.openAs(who, owner, segment) : null);
  const found = yield* Effect.promise(async () =>
    parts[0] == "_home"
      ? await at(HOME_OWNER, HOME_SLUG)
      : parts.length >= 2
        ? await (parts[0] == "d" ? byId(parts[1]) : at(parts[0], parts[1]))
        : parts.length == 1
          ? ((await byId(parts[0])) ?? (await at(who.login, parts[0])))
          : null
  );
  // (Without what follows a "?" or "#": a name is not a secret, a fragment may be one.)
  if (!found)
    return yield* new OperationError({
      message: `There's no document "${ref.trim().replace(/[?#].*$/s, "")}". list_documents lists yours.`,
      status: 404,
    });
  if (who.onlyDoc != null && found.doc.id != who.onlyDoc)
    return yield* new OperationError({ message: "This token reaches one document only, and that isn't it.", status: 403 });
  return found;
});

/**
 * The document a caller names, whatever they may do with it: for an action of someone with no role in it.
 */
export const namedDocument = (caller: Caller, ref: unknown): Effect.Effect<DocRow, OperationError> =>
  Effect.map(named(caller, ref), (found) => found.doc);

/** No opening a link (which grants access) while merely preparing a question. */
export const approvalDocument = Effect.fnUntraced(function* (
  caller: Caller,
  ref: unknown,
  op: string
): Effect.fn.Return<string, OperationError> {
  if (typeof ref === "string" && linkToken(ref, caller.origin) != null)
    return yield* new OperationError({ message: "Give the document address or id, not a share link.", status: 400 });
  const action = op === "delete_document" ? "delete" : op === "share_document" ? "open" : "edit";
  const { title, address } = described(yield* findDocument(caller, ref, action), caller);
  return title ? `${title} (${address})` : address;
});

/** The document a caller names, if they may do `action` with it. */
export const findDocument = (caller: Caller, ref: unknown, action: Action): Effect.Effect<DocRow, OperationError> =>
  Effect.map(findWithRole(caller, ref, action), (found) => found.doc);

/**
 * findDocument, with the caller's role on it, and whether they may share it: for an answer that says what else they
 * may do, without asking again. No action (null): whatever they may do with it.
 */
export const findWithRole = Effect.fnUntraced(function* (
  caller: Caller,
  ref: unknown,
  action: Action | null
): Effect.fn.Return<{ doc: DocRow; role: Role | null; shares: boolean }, OperationError> {
  const found = yield* named(caller, ref);
  if (action && !roleMay(found.role, action)) {
    return yield* new OperationError({
      message:
        action == "delete"
          ? "Only its owner can delete a document."
          : action == "comment"
            ? "You can't see or add comments on that document."
            : `You can't ${action} that document.`,
      status: 403,
    });
  }
  return found;
});

/** A document as answers name it: its id, title, address, and URL where the origin is known. */
export function described(doc: DocRow, { origin }: Caller) {
  const name = nameOf(doc);
  return { id: doc.id, title: name.title, address: name.address, ...(origin ? { url: origin + name.address } : {}) };
}

/** Who a caller acts as, in a document: their login, and how when not in person (the document names its participant so). */
export const actOf = (caller: Caller): Act => ({
  login: caller.who.login.toLowerCase(),
  ...(caller.who.via ? { via: caller.who.via } : {}),
  ...(caller.token?.id ? { grant: caller.token.id } : {}),
});

/**
 * A request to a document's own host, as the caller: their person, what they may do there, and how they act
 * (the document names its participant so: a user in person, or via their agent). A user's own agent's call names its
 * turn too (`turn`).
 */
export const callDocument = Effect.fnUntraced(function* (
  caller: Caller,
  doc: Route,
  path: string,
  init: RequestInit
): Effect.fn.Return<Response, OperationError | DocumentBehind> {
  const platform = caller.platform,
    origin = caller.origin ?? "https://erga.invalid";
  if (!platform) return yield* noPlatform();
  const url = new URL(path, origin);
  const person = { login: caller.who.login, name: caller.name ?? caller.who.login };
  caller.ranIn?.(doc);
  const request = forwardedAs(new Request(url, init), url, url.pathname, person, caller.who, undefined, caller.token?.id ?? null);
  if (caller.turn) request.headers.set(DOC_HEADERS.turn, caller.turn);
  return yield* Effect.tryPromise({
    try: () => platform.docs.fetch(doc, request),
    // (A document that still runs the code from before a deploy refuses: worker/objects/document-stub.ts. Any other failure is a defect.)
    catch: (e) => {
      if (e instanceof DocumentBehind) return e;
      throw e;
    },
  });
});

/** A typed HttpApiClient for one document's host API (contracts/http/document.ts), forwarding as `caller`. */
function documentClient(caller: Caller, doc: Route) {
  const origin = caller.origin ?? "https://erga.invalid";
  const docFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), origin);
    // (As a Promise for the HTTP client: a refusal rejects it, and comes back as the transport's cause.)
    return Effect.runPromise(callDocument(caller, doc, url.pathname + url.search, init ?? {}));
  }) as typeof fetch;
  return HttpApiClient.make(DocumentApi, { baseUrl: origin }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, docFetch),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false)
  );
}

/** One of a document's operations, run in the document as the caller (POST /api/operations/<name> there, which only the server reaches). */
export const runInDocument = Effect.fnUntraced(function* (
  caller: Caller,
  doc: Route,
  name: string,
  args: Record<string, unknown>
): Effect.fn.Return<ToolContent[], OperationError | DocumentBehind> {
  // Drop undefined keys (matching JSON.stringify) before Effect's JSON codec encodes the payload.
  const payload = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
  const res = yield* Effect.result(
    Effect.gen(function* () {
      const client = yield* documentClient(caller, doc);
      const { content } = yield* client.operations.run({ params: { name }, payload });
      return [...content];
    })
  );
  if (res._tag == "Success") return res.success;
  const e = res.failure;
  if (e instanceof NoSuchOperation) return yield* new OperationError({ message: e.error, status: 404 });
  if (e instanceof OperationFailed || e instanceof BadRequest) return yield* new OperationError({ message: e.error, status: 400 });
  if (HttpClientError.isHttpClientError(e)) {
    if (e.reason._tag == "TransportError" && e.reason.cause instanceof DocumentBehind) return yield* Effect.fail(e.reason.cause);
    const status = "response" in e.reason ? e.reason.response.status : 500;
    const body = "response" in e.reason ? yield* Effect.orElseSucceed(e.reason.response.json, () => null) : null;
    const msg =
      typeof (body as { error?: unknown } | null)?.error == "string"
        ? (body as { error: string }).error
        : `The document answered ${status}.`;
    return yield* new OperationError({ message: msg, status: status >= 400 && status < 500 ? status : 500 });
  }
  return yield* new OperationError({ message: e instanceof Error ? e.message : String(e), status: 500 });
});

/** Tells a document's host that an agent's turn is done (POST /api/turn-done), ending presence and cutting a version. */
export async function turnDone(caller: Caller, doc: Route): Promise<void> {
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* documentClient(caller, doc);
      yield* client.operations.done({});
    }).pipe(Effect.ignore)
  );
}
