// Local development only (DEV_LOGIN, which a deployed Worker never has: dev-only.ts): a line in the server's output for
// each answer of the agent panel's routes (/api/agent...), for each call the route makes to the person's agent object
// (PersonAgent) as the Worker hears its return, and for each call's end inside the object. A failed wait's note shows
// them (tests/e2e/helpers/heard.ts), so a request with no answer says which side lost it: steady.e2e's DELETE and POST
// that never answered while the object broadcast its reset (12-12 and 12-14). Each line has only a name, a method,
// a path, a status and times: no argument, no answer's body (they carry the person's words and keys).
//
//   erga-agent <ms since 1970> <request> <what>
//
// <request> is the route's request (a random id), "-" inside the object (it does not hear the id).

import { AsyncLocalStorage } from "node:async_hooks";
import { isAgentPath } from "../agents/person/routes.ts";

const request = new AsyncLocalStorage<string>();
const line = (id: string, what: string) => console.log(`erga-agent ${Date.now()} ${id} ${what}`);

/** Runs an agent route's request `f`, saying its answer and how long it took. */
export async function tracedRoute(env: { DEV_LOGIN?: string }, asked: Request, f: () => Promise<Response>): Promise<Response> {
  const url = new URL(asked.url);
  if (!env.DEV_LOGIN || !isAgentPath(url.pathname)) return f();
  const id = crypto.randomUUID().slice(0, 8),
    started = Date.now(),
    doc = url.searchParams.get("doc"),
    what = `${asked.method} ${url.pathname}${doc ? `?doc=${doc.slice(0, 40)}` : ""}`;
  line(id, `${what}: asked`);
  const answer = await request.run(id, f);
  line(id, `${what}: answered ${answer.status} in ${Date.now() - started} ms`);
  return answer;
}

/**
 * `target`, saying when each of its methods' promises settles and after how long: `name` is the object's (the Worker's
 * stub of PersonAgent, or PersonAgents inside it), `only`: these methods only. In the Worker (no `only`), a call outside
 * an agent route's request (a comment's task, say) has no line. Unchanged without DEV_LOGIN.
 */
export function traced<T extends object>(env: { DEV_LOGIN?: string }, name: string, target: T, only?: readonly (keyof T)[]): T {
  if (!env.DEV_LOGIN) return target;
  return new Proxy(target, {
    get(t, key) {
      const v = Reflect.get(t, key);
      // (`then`: an RPC stub answers any name; a wrapped `then` would make it look like a promise.)
      if (typeof v != "function" || typeof key != "string" || key == "then" || (only && !only.includes(key as keyof T))) return v;
      return (...args: unknown[]) => {
        const id = request.getStore() ?? (only ? "-" : null),
          started = Date.now();
        // (Reflect.apply: a stub's method is a stub too, and would send `apply` as a call.)
        const out: unknown = Reflect.apply(v, t, args);
        // (An RPC call's answer is a thenable, not always a Promise.)
        if (id == null || typeof (out as PromiseLike<unknown> | null)?.then != "function") return out;
        return Promise.resolve(out).then(
          (r) => (line(id, `${name}.${key}: returned in ${Date.now() - started} ms`), r),
          (e: unknown) => {
            line(id, `${name}.${key}: failed in ${Date.now() - started} ms`);
            throw e;
          }
        );
      };
    },
  });
}
