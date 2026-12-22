import type { BrowserBinding } from "../../worker/cdp";

/** A socket that answers each call: with `fail`'s error for those methods, else an empty result (ids for the few that need one). */
function socket(fail: string[], answer: (method: string, reply: () => void) => void) {
  const listeners: Record<string, ((e: any) => void)[]> = {};
  const ws = {
    closed: false,
    accept() {},
    addEventListener(type: string, f: (e: any) => void) {
      (listeners[type] ??= []).push(f);
    },
    event(method: string, params: object) {
      for (const f of listeners.message ?? []) f({ data: JSON.stringify({ method, params, sessionId: "s1" }) });
    },
    send(text: string) {
      const m = JSON.parse(text);
      const result = { targetId: "t1", sessionId: "s1", browserContextId: "c1", loaderId: "l1", frameTree: { frame: { id: "f1" } } };
      const reply = fail.includes(m.method) ? { id: m.id, error: { message: `no ${m.method}` } } : { id: m.id, result };
      answer(m.method, () => {
        for (const f of listeners.message ?? []) f({ data: JSON.stringify(reply) });
      });
    },
    close() {
      ws.closed = true;
      for (const f of listeners.close ?? []) f({});
    },
  };
  return ws;
}

/** Pause one method to deliver its answer after the deadline. */
export function binding(fail: string[] = [], pause?: string) {
  const calls: string[] = [];
  let release: (() => void) | undefined;
  const answer = (method: string, reply: () => void) => {
    calls.push(method);
    if (method === pause) release = reply;
    else queueMicrotask(reply);
  };
  const made: ReturnType<typeof socket>[] = [];
  const b: BrowserBinding = {
    fetch: async (input) => {
      const url = new URL(input);
      if (url.pathname == "/v1/sessions") return Response.json({ sessions: [] });
      if (url.pathname == "/v1/devtools/browser") return Response.json({ sessionId: `x${made.length}` });
      await new Promise<void>((resolve) => answer("connect", resolve));
      const ws = socket(fail, answer);
      made.push(ws);
      return Object.assign(new Response(null), { webSocket: ws });
    },
  };
  return { b, made, calls, release: () => release?.() };
}
