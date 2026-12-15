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

/** One call to the database or a document's Durable Object, counted against the request it's made for (if any). */
export async function counted<T>(kind: "db" | "doc", call: () => Promise<T>): Promise<T> {
  const t = current.getStore();
  const started = Date.now();
  if (t) t[kind]++;
  try {
    return await call();
  } finally {
    if (t) t[kind == "db" ? "dbMs" : "docMs"] += Date.now() - started;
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

// A Durable Object's events, timed: how long each took, from its start to its answer, and each outside call it waited on (its
// storage, R2). An event over EVENT_SLOW_MS, or one that waited CALL_SLOW_MS on a call, is logged; an
// event that Observability shows as long but that has no such line was held after its work was done.

interface ObjectEvent {
  calls: [name: string, ms: number][];
  open: boolean;
}
const inEvent = new AsyncLocalStorage<ObjectEvent>();

/** An object's event this long is logged (timedEvent). */
const EVENT_SLOW_MS = 2_000;
/** An outside call this long is logged, with its event (timedCalls). */
const CALL_SLOW_MS = 500;

/**
 * Runs `work`, one event of an object (`kind`: its entry point, and what else to say of it, as the event ends), and logs
 * it if it was slow or waited on a slow call.
 */
export async function timedEvent<T>(kind: () => string, work: () => Promise<T>, log: (line: string) => void, now = Date.now): Promise<T> {
  const ev: ObjectEvent = { calls: [], open: true };
  const from = now();
  try {
    return await inEvent.run(ev, work);
  } finally {
    ev.open = false;
    const ms = now() - from;
    const slow = ev.calls.filter(([, t]) => t >= CALL_SLOW_MS);
    if (ms >= EVENT_SLOW_MS || slow.length)
      log(`  event ${kind()}: took ${ms} ms${slow.length ? `; waited on ${slow.map(([n, t]) => `${n} ${t} ms`).join(", ")}` : ""}`);
  }
}

/**
 * `target` (a binding, the object's storage, another object's stub), with each call that answers later timed: counted
 * against the event that made it, or logged if slow when no event did (the object's own background work). The answer
 * is the call's own, untouched. Trap: not for another object's stub or namespace: behind a proxy their calls break
 * (a render's page, a problem sent to a person's agent failed in the tests).
 */
export function timedCalls<T extends object>(target: T, name: string, log: (line: string) => void, now = Date.now): T {
  return new Proxy(target, {
    get(t, p) {
      const v = Reflect.get(t, p, t) as unknown;
      if (typeof v != "function") return v;
      return (...args: unknown[]) => {
        const from = now();
        const answer = (v as (...a: unknown[]) => unknown).apply(t, args);
        const call = `${name}.${String(p)}`;
        if (answer != null && typeof (answer as PromiseLike<unknown>).then == "function") {
          const ev = inEvent.getStore();
          const done = () => {
            const ms = now() - from;
            if (ev?.open) ev.calls.push([call, ms]);
            else if (ms >= CALL_SLOW_MS) log(`  call ${call} ${ms} ms${ev ? " (after its event)" : ""}`);
          };
          (answer as PromiseLike<unknown>).then(done, done);
        }
        return answer;
      };
    },
  });
}

/**
 * An object's bindings (`env`), with those named in `only` timed (timedCalls). Only those the object's own code calls:
 * a binding handed to another API (the browser, a worker loader) must stay itself, and D1 logs its own slow queries.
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
