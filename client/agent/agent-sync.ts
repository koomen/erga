// Plain-TS request helpers for the agent panel (client/agent/person-agent.ts):
// bounded retry for POST /api/agent without double-random backoff jitter, and latest-wins state loading.

import type { AgentState } from "../../contracts/http/agent";
import type { Log } from "../../contracts/http/agent-log";
import { backoff, transient } from "../live/client";
import { isLocalChoiceId } from "../common/agent-panel";
import { sleep } from "../../shared/time";

export const POST_RETRY_MS = 45_000;
export const MAX_LOAD_RETRIES = 8;
export const MAX_HEARD_RETRIES = 5;

export interface RetryDeps {
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  delay?: (attempt: number) => number;
  deadlineMs?: number;
}

/** Retries a transient failed POST until it succeeds, fails permanently, or the next backoff would pass the deadline. */
export async function retryPost(
  send: () => Promise<Response>,
  { now = Date.now, wait = sleep, delay = backoff, deadlineMs = POST_RETRY_MS }: RetryDeps = {}
): Promise<Response | Error> {
  const until = now() + deadlineMs;
  for (let i = 0; ; i++) {
    const res = await send().catch((e: Error) => e);
    if (!transient(res) || (!(res instanceof Response) && res.name == "TimeoutError")) return res;
    const d = delay(i);
    if (now() + d > until) return res;
    await wait(d);
  }
}

export interface AgentLoaderDeps {
  call: (path: string, init?: RequestInit) => Promise<Response>;
  isService: () => boolean;
  heard: () => number;
  onService: (a: AgentState, signal: AbortSignal) => Promise<void>;
  onState: (a: AgentState, log: Log | undefined) => void;
  delay?: (attempt: number) => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

/** Coordinates GET /api/agent + /api/agent/conversation with latest-wins AbortController cancellation. */
export function createAgentLoader({
  call,
  isService,
  heard,
  onService,
  onState,
  delay = backoff,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
}: AgentLoaderDeps) {
  let active: { ac: AbortController; keptAc: AbortController; tries: number; fresh: boolean } | null = null;
  let retry: { id: ReturnType<typeof setTimeout>; fresh: boolean } | null = null;
  let down = 0;

  const cancel = () => {
    if (retry) {
      clearTimer(retry.id);
      retry = null;
    }
    if (!active) return;
    const prev = active;
    active = null;
    prev.ac.abort();
    prev.keptAc.abort();
  };

  async function load(tries = 0, fresh = false): Promise<void> {
    cancel();
    const ac = new AbortController();
    const keptAc = new AbortController();
    const run = { ac, keptAc, tries, fresh };
    active = run;
    const was = heard();

    const kept = isService()
      ? Promise.resolve(null)
      : (call("/api/agent/conversation", { signal: keptAc.signal })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null) as Promise<{ log?: Log } | null>);

    const res = await call(fresh ? "/api/agent?fresh" : "/api/agent", { signal: ac.signal }).catch((e: Error) => e);
    const again = transient(res);
    const a = (
      res instanceof Response
        ? res.ok
          ? await res.json().catch((e: Error) => ({ enabled: false, reason: e.message }))
          : {
              enabled: false,
              reason:
                ((await res.json().catch(() => null)) as { error?: string } | null)?.error?.replace(/\.$/, "") ??
                `the server answered ${res.status}`,
            }
        : { enabled: false, reason: res.message }
    ) as AgentState;

    if (active !== run) return;

    // The server restarting (a redeploy): ask again shortly, as the panel was, rather than call the agent off.
    if (!a.enabled && again && down < MAX_LOAD_RETRIES) {
      keptAc.abort();
      active = null;
      const wait = delay(down++);
      retry = {
        fresh,
        id: setTimer(() => {
          retry = null;
          void load(0, fresh);
        }, wait),
      };
      return;
    }
    down = 0;

    if (a.service && !isLocalChoiceId(a.choice)) {
      keptAc.abort();
      await onService(a, ac.signal);
      if (active === run) active = null;
      return;
    }

    if (a.log !== undefined) keptAc.abort();
    const l = a.log ?? (await kept)?.log;
    if (active !== run) return;
    if (heard() != was && tries < MAX_HEARD_RETRIES) return load(tries + 1, fresh);
    active = null;
    onState(a, l);
  }

  return {
    load,
    /** Cancels any in-flight load or retry timer after authoritative state arrives; restarts if initial log is still needed. */
    supersede(needsReload = false) {
      const prev = active;
      const pending = retry;
      cancel();
      down = 0;
      if (needsReload && (prev || pending)) {
        const tries = prev ? prev.tries : 0;
        if (tries < MAX_HEARD_RETRIES) void load(tries + 1, prev ? prev.fresh : pending!.fresh);
      }
    },
    /** Cancels in-flight fetches and timers on teardown. */
    dispose() {
      cancel();
    },
  };
}
