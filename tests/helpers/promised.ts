// An object whose methods answer Effects, with each Effect run to a Promise, as
// the Durable Object runs a Document's (worker/objects/document.ts): what the
// tests await. Other methods and fields are as they are.

import * as Effect from "effect/Effect";

// A proxy can't inspect requirements at runtime. Only expose methods whose Effects run without services.
export type Promised<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => Effect.Effect<infer V, infer _E, infer R>
    ? [R] extends [never]
      ? (...args: A) => Promise<V>
      : never
    : T[K];
};

export function promised<T extends object>(target: T): Promised<T> & { readonly self: T } {
  const runnable = (r: unknown): r is Effect.Effect<unknown, unknown> => Effect.isEffect(r);
  return new Proxy(target, {
    get(t, key) {
      if (key == "self") return t;
      const v = Reflect.get(t, key, t);
      if (typeof v != "function") return v;
      return (...args: unknown[]) => {
        const r = v.apply(t, args);
        return runnable(r) ? Effect.runPromise(r) : r;
      };
    },
  }) as Promised<T> & { readonly self: T };
}
