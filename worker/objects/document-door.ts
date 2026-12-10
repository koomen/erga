// The document object's one door: a request by its name and its arguments (DocumentObject.call), which every caller
// goes through (document-stub.ts). No type of the Worker's here: a unit test runs it (tests/unit/worker/document-door.test.ts).

/** The object's methods the Worker calls. */
export const CALLS = [
  "create",
  "keep",
  "link",
  "write",
  "paths",
  "index",
  "snapshot",
  "delete",
  "notify",
  "diskPath",
  "versionsState",
  "restore",
  "currentFiles",
  "tree",
  "treeOp",
  "fileList",
  "rename",
  "setPermissions",
  "view",
  "comments",
  "evict",
] as const;
export type Call = (typeof CALLS)[number];

/** The answer of the object's one door (`call`): the method's own answer, or that this object's code has no such method. */
export type CallAnswer = { ok: true; value: unknown } | { ok: false; unknown: string };

/**
 * The one door: runs the method `op` of `target` with `args`, if `op` is one of `calls`. A name the object's code does
 * not know is an answer, not a failed call: an object that still runs the code from before a deploy (document-stub.ts) then says so, and the Worker can answer for it.
 */
export async function throughDoor(target: object, calls: readonly string[], op: string, args: readonly unknown[]): Promise<CallAnswer> {
  const method = calls.includes(op) ? (target as Record<string, unknown>)[op] : undefined;
  if (typeof method != "function") return { ok: false, unknown: op };
  return { ok: true, value: await method.apply(target, args) };
}

/** The object's stub, as Cloudflare gives it: the door, and the requests of the web. */
export type Door = { call(op: string, args: readonly unknown[]): Promise<CallAnswer>; fetch(request: Request): Promise<Response> };

/**
 * The calls that may go again after the object reset (a deploy: Cloudflare's "Durable Object reset because its code
 * was updated", an error it marks `retryable`), when nobody knows whether the first one ran: they only read, or
 * (create) do nothing a second time. A write such as `write` or `comments` could land twice, so it fails instead.
 */
export const AGAIN: readonly Call[] = [
  "create",
  "paths",
  "index",
  "snapshot",
  "diskPath",
  "versionsState",
  "currentFiles",
  "tree",
  "fileList",
];
const TRIES = 3;

/** A reset object's failure, which Cloudflare says may go again (and not an overloaded one's, which more calls make worse). */
export const isReset = (e: unknown): boolean =>
  e instanceof Error && (e as { retryable?: unknown }).retryable === true && (e as { overloaded?: unknown }).overloaded !== true;

/**
 * The caller's side of the door: a function for each call, which sends its name and arguments through the door that
 * `open` gives and gives the method's answer. An object that doesn't know the call fails with `behind(op, false)`. A call
 * of AGAIN that fails with a reset goes again, through a new door (a stub that threw may stay broken), TRIES times at
 * most; a reset that does not go again fails with `behind(op, true)`.
 */
export function callsThrough(
  open: () => Pick<Door, "call">,
  behind: (op: Call, reset: boolean) => Error,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))
): Record<Call, (...args: unknown[]) => Promise<unknown>> {
  const through =
    (op: Call) =>
    async (...args: unknown[]): Promise<unknown> => {
      for (let tries = 1; ; tries++) {
        const answer = await open()
          .call(op, args)
          .catch((e: unknown) => {
            if (!isReset(e)) throw e;
            if (tries < TRIES && AGAIN.includes(op)) return null;
            throw behind(op, true);
          });
        if (answer == null) {
          await pause(100 * tries);
          continue;
        }
        if (!answer.ok) throw behind(op, false);
        // create answers false when the id is taken: after a reset, that is the first try's own document.
        return op == "create" && tries > 1 && answer.value === false ? true : answer.value;
      }
    };
  return Object.fromEntries(CALLS.map((op) => [op, through(op)])) as Record<Call, (...args: unknown[]) => Promise<unknown>>;
}
