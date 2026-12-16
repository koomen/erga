// Where a request's time went, for its Server-Timing header:
// how many times it asked the database (D1) and documents' Durable Objects,
// and how long those took, added up (calls made at once each count). On
// a deployed instance each is a round trip from wherever the Worker runs, so the count is
// what makes a page slow or fast.

import { AsyncLocalStorage } from "node:async_hooks";

interface Tally {
  db: number;
  dbMs: number;
  doc: number;
  docMs: number;
}
const current = new AsyncLocalStorage<Tally>();

/** Runs `f` (a request), counting what it asks of the database and documents: its answer, and the Server-Timing entries. */
export async function tallied<T>(f: () => Promise<T>): Promise<{ value: T; timing: string[] }> {
  const t: Tally = { db: 0, dbMs: 0, doc: 0, docMs: 0 };
  const value = await current.run(t, f);
  const timing = [
    ...(t.db ? [`db;desc="${t.db} quer${t.db == 1 ? "y" : "ies"}";dur=${t.dbMs}`] : []),
    ...(t.doc ? [`doc;desc="${t.doc} call${t.doc == 1 ? "" : "s"}";dur=${t.docMs}`] : []),
  ];
  return { value, timing };
}

/** The request a call is made for (its tally: one object each), if a request's: none in a Durable Object. */
export const thisRequest = (): object | undefined => current.getStore();

/**
 * One call to the database or a document's Durable Object, counted against the request it's made for (if any), and
 * timed as `name` (its SQL, its method) for the request's event (timedEvent).
 */
export async function counted<T>(kind: "db" | "doc", call: () => Promise<T>, name: string = kind): Promise<T> {
  const t = current.getStore();
  const ev = inEvent.getStore();
  const started = Date.now();
  if (t) t[kind]++;
  try {
    return await call();
  } finally {
    const ms = Date.now() - started;
    if (t) t[kind == "db" ? "dbMs" : "docMs"] += ms;
    if (ev?.open) ev.calls.push([`${kind} ${name.replace(/\s+/g, " ").trim().slice(0, 60)}`, ms]);
  }
}

/** A query slower than this is logged: D1 answers in tens of milliseconds, and its stalls of seconds hold up every page. */
export const SLOW_QUERY_MS = 500;

/** What D1 says of a call: how long the SQL took in the database, and how many times D1 tried it. */
export interface D1Took {
  duration?: number;
  total_attempts?: number;
}

/**
 * The log line for a slow query (null: not slow): how long it took here, how long D1 says the SQL took (the rest is
 * the trip and D1's queue), its attempts, and the SQL with no parameters (they may be secrets or tokens).
 */
export function slowQueryLine(ms: number, sql: string, took?: D1Took): string | null {
  if (ms < SLOW_QUERY_MS) return null;
  const inD1 = typeof took?.duration == "number" ? `, sql ${Math.round(took.duration * 10) / 10}ms` : "";
  const attempts = took?.total_attempts && took.total_attempts > 1 ? `, ${took.total_attempts} attempts` : "";
  return `slow d1 query: ${ms}ms${inD1}${attempts}: ${sql.replace(/\s+/g, " ").trim().slice(0, 200)}`;
}

// A Durable Object's events, and the Worker's requests, timed: how long each took, from its start to its answer, and each
// outside call it waited on (storage, R2, D1, another object, work after the answer). An event over its `event` ms, or
// one that waited its `call` ms on a call, is logged; an event that Observability shows as long but that has no such
// line was held after its work was done.

interface ObjectEvent {
  calls: [name: string, ms: number][];
  open: boolean;
  slow: Slow;
}
const inEvent = new AsyncLocalStorage<ObjectEvent>();

/** How long an event (`event`), or one of its calls (`call`), takes before it is logged. */
export interface Slow {
  event: number;
  call: number;
}
/** A step this long is named in the line of an event that was slow. */
const STEP_MS = 250;
/** An object's: its event logged at 2 s, a call at 0.5 s. */
const OBJECT_SLOW: Slow = { event: 2_000, call: 500 };
/** The Worker's: a request, or one of its calls, logged at 1 s (a tool call answers in tenths of a second). */
export const REQUEST_SLOW: Slow = { event: 1_000, call: 1_000 };

/**
 * Runs `work`, an object's event or a Worker's request (`kind`: its entry point, and what else to say of it, as it ends), and logs
 * it if it was slow or waited on a slow call.
 */
export async function timedEvent<T>(
  kind: () => string,
  work: () => Promise<T>,
  log: (line: string) => void,
  now = Date.now,
  limits: Slow = OBJECT_SLOW
): Promise<T> {
  const ev: ObjectEvent = { calls: [], open: true, slow: limits };
  const from = now();
  try {
    return await inEvent.run(ev, work);
  } finally {
    ev.open = false;
    const ms = now() - from;
    // (A slow event names its steps from STEP_MS: several that are each under `call` add up.)
    const slow = ev.calls.filter(([, t]) => t >= (ms >= limits.event ? Math.min(limits.call, STEP_MS) : limits.call));
    if (ms >= limits.event || slow.length)
      log(`  event ${kind()}: took ${ms} ms${slow.length ? `; waited on ${slow.map(([n, t]) => `${n} ${t} ms`).join(", ")}` : ""}`);
  }
}

/**
 * `target` (a binding, the object's storage, another object's stub), with each call that answers later timed: counted
 * against the event that made it, or logged if slow when no event did (the object's own background work). The answer
 * is the call's own, untouched. Trap: not for a namespace: what its getByName answers is a stub, which looks like a
 * promise (it answers `then`), and timing it sends `then` to the object (a render's page failed in the tests).
 */
export function timedCalls<T extends object>(target: T, name: string, log: (line: string) => void, now = Date.now): T {
  return new Proxy(target, {
    get(t, p) {
      const v = Reflect.get(t, p, t) as unknown;
      // (`then`: a stub answers any name, and a wrapped `then` would make it look like a promise.)
      if (typeof v != "function" || p == "then") return v;
      return (...args: unknown[]) => {
        const from = now();
        // (Reflect.apply: a stub's method is a stub too, and would send `apply` as a call.)
        const answer: unknown = Reflect.apply(v, t, args);
        const call = `${name}.${String(p)}`;
        if (answer != null && typeof (answer as PromiseLike<unknown>).then == "function")
          timedWork(call, answer as PromiseLike<unknown>, log, now, from);
        return answer;
      };
    },
  });
}

/**
 * `work` (started at `from`), timed as `call`: counted against the event that started it, or logged if slow when that
 * event has ended (work after the answer: a Worker's waitUntil) or none started it.
 */
export function timedWork(call: string, work: PromiseLike<unknown>, log: (line: string) => void, now = Date.now, from = now()): void {
  const ev = inEvent.getStore();
  const done = () => {
    const ms = now() - from;
    if (ev?.open) ev.calls.push([call, ms]);
    else if (ms >= (ev ? ev.slow.call : OBJECT_SLOW.call)) log(`  call ${call} ${ms} ms${ev ? " (after its event)" : ""}`);
  };
  work.then(done, done);
}

/**
 * An object's bindings (`env`), with those named in `only` timed (timedCalls). Only those the object's own code calls:
 * a binding handed to another API (the browser, a worker loader) must stay itself, and D1 is timed by counted (its
 * slow queries are also logged on their own: slowQueryLine).
 */
export function timedBindings<E extends object>(env: E, log: (line: string) => void, only: string[]): E {
  const timed = new Map<string, object>();
  return new Proxy(env, {
    get(t, p) {
      const v = Reflect.get(t, p, t) as unknown;
      if (typeof p != "string" || v == null || typeof v != "object" || !only.includes(p)) return v;
      let w = timed.get(p);
      if (!w) timed.set(p, (w = timedCalls(v as object, p, log)));
      return w;
    },
  });
}
