// The law of the operations' refusals. Every kind an operation can refuse with (Refusal,
// server/operations/operation.ts) reaches the caller as that refusal's own words and its own status, over
// POST /api/tools/<name> too. None comes out as "The tool failed", a 500 that an agent takes for a broken server and
// tries again. The kinds are in the types: REFUSALS (tests/helpers/refusals.ts) has one of each, and the typecheck
// fails there when Refusal gets one more. The other way round is at this file's end: an operation that refuses with
// a kind Refusal does not name is no Operation.

import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { allTools, runTool } from "../../../agents/tools";
import { ConfigError, CredentialError, Directory, NotAllowed, NotFound } from "../../../server/directory/index.ts";
import { AuthError, ScopeError } from "../../../server/identity/index.ts";
import {
  type Caller,
  ofDocument,
  type Operation,
  type OperationError,
  OPERATIONS,
  type Refusal,
} from "../../../server/operations/index.ts";
import { person, server } from "../../helpers/app";
import { memory } from "../../helpers/memory-sql";
import { REFUSAL_KINDS, REFUSALS } from "../../helpers/refusals.ts";

const run = (name: string, ctx: Caller, args: Record<string, unknown>) =>
  (runTool(allTools().find((t) => t.name == name)!, args, ctx) as Promise<unknown>).then(
    () => 200,
    (e: OperationError) => e.status
  );

/** A made-up operation, which refuses with `refusal`. */
const SPEC = { name: "refuses", description: "Refuses.", ui: "test", result: Schema.String, parameters: Schema.Struct({}) };

test("every kind of refusal reaches the caller as its own words and status, never as a failed tool", async () => {
  const ada = await person(server());
  let refusal: Refusal;
  OPERATIONS.push({ ...SPEC, run: () => Effect.fail(refusal) });
  try {
    for (const kind of REFUSAL_KINDS) {
      refusal = REFUSALS[kind](`${kind}'s words`);
      const { message, status } = refusal;
      const offer = "offer" in refusal && refusal.offer ? { offer: refusal.offer } : {};
      // As a page, or an outside agent, gets it (an agent's own tool call: dev/oracles/api/ops-operation-checks.ts).
      const r = await ada.get("/api/tools/refuses", { method: "POST", headers: { Origin: ada.origin }, body: "{}" });
      expect([r.status, await r.json()]).toEqual([status, { ok: false, error: message, ...offer }]);
    }
  } finally {
    OPERATIONS.pop();
  }
});

// (What a defect answers, "The tool failed" and a 500: dev/oracles/api/server-api-mcp-checks.ts.)
test("a document's call: a throw that is no refusal of its object stays a defect, which no handler of refusals takes", async () => {
  const thrown = async () => {
    throw new ScopeError({ message: "no document gives this" });
  };
  const handled = ofDocument(thrown).pipe(Effect.catch(() => Effect.succeed("handled")));
  expect(await Effect.runPromise(handled).catch((e: unknown) => e)).toBeInstanceOf(ScopeError);
});

// (The words of a message can change, and its status can't: server/directory/users.ts.)
test("each kind of failure has its status", () => {
  const message = "any words";
  expect(new NotFound({ message }).status).toBe(404);
  expect(new NotAllowed({ message }).status).toBe(403);
  expect(new ScopeError({ message }).status).toBe(403);
  expect(new ConfigError({ message }).status).toBe(400);
  expect(new CredentialError({ message }).status).toBe(400);
  expect(new AuthError({ message }).status).toBe(400);
});

test("an operation answers the failure's status: not found 404, not allowed 403, bad input 400", async () => {
  const dir = new Directory(memory(), { admins: ["root"] });
  await Effect.runPromise(dir.users.add({ login: "root", admin: true }, "bo"));
  const root: Caller = { dir, who: { login: "root", admin: true } };
  expect(await run("set_user", root, { action: "role", login: "nobody", role: "user" })).toBe(404);
  expect(await run("share_document", root, { document: "aaaaaaaa", login: "bo", role: "viewer" })).toBe(404);
  // The server keeps an admin.
  expect(await run("set_user", root, { action: "role", login: "root", role: "user" })).toBe(403);
  expect(await run("set_setting", root, { key: "no_such_setting", value: 1 })).toBe(400);
});

// The other half of the law, held by the typecheck: an operation can't refuse with a kind that Refusal does not name.
// So a new kind goes into Refusal first, and from there into `worded` and REFUSALS, which the typecheck then names.
class Unworded extends Schema.TaggedError<Unworded>()("Unworded", { message: Schema.String }) {}
type MayRefuseWith<E> = Effect.Effect<never, E> extends ReturnType<Operation["run"]> ? true : false;
export const NAMED: MayRefuseWith<NotFound> = true;
export const UNNAMED: MayRefuseWith<Unworded> = false;
