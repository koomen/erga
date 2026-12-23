// Quartermaster web API adapter implementing AgentServiceAdapter (`kind = "quartermaster"`).
// Talks directly from the browser to any Quartermaster instance using its CORS-enabled web API with cookies
// (`credentials: "include"`), so runs execute on Quartermaster and continue after the browser tab closes:
//
//   GET  /me                          { user, displayName? } | 401 { loginUrl }
//   GET  /api/sessions                { sessions: [...] }
//   GET  /api/sessions/row?threadRef  { session: { id } } | 404
//   GET  /api/sessions/:id?tailTurns  { session, items }
//   GET  /api/sessions/:id/approvals  { approvals }
//   GET  /api/runs/active?threadRef   { runId }
//   GET  /api/runs/:id                { status, result, partial? }
//   GET  /api/runs/:id/events         SSE stream (translated to AG-UI-aligned AgentServiceEvents)
//   POST /api/turn                    { text, threadRef, midTurn, declinePendingApprovals, idempotencyKey, timezone, surfaceBriefing }
//   POST /api/runs/:id/signal         { kind: "abort" }
//   POST /api/approvals/:id           { approved, idempotencyKey }
//
// A message always asks to steer (`midTurn: "steer"`), as Quartermaster's own Steer button does. Trap: without it,
// Quartermaster steers only a run that the person began. In one that it began by itself (a job it watched ended, a
// schedule), the message waits until all of the run's work is over.

import {
  qmConnectionFinder,
  qmEventToServiceEvents,
  qmHeard,
  qmHistoryConnections,
  qmHistoryToLogItems,
  qmSnapshotToServiceEvents,
  qmTurnToServiceEvents,
  serviceBriefing,
  type AgentServiceAdapter,
  type AgentServiceApproval,
  type AgentServiceEvent,
  type AgentServiceIdentity,
  type AgentServiceStartInput,
  type AgentServiceStartResult,
  type AgentServiceStream,
  type AgentServiceThreadState,
  type AgentServiceThreadSummary,
  type QmEvent,
  type QmItem,
  type QmSnapshot,
  type QmTurn,
} from "./service-adapter";
import { backoff } from "../live/client";

/** How long a request waits for its answer: a message with none is unconfirmed, and the next one goes. */
const ANSWER_MS = 30_000;

interface QmSessionRow {
  id?: string;
  threadRef?: string;
  title?: string | null;
  updatedAt?: number | string | null;
  createdAt?: number | string | null;
}

const timestampOf = (v: number | string | null | undefined): number | undefined => {
  if (typeof v == "number" && Number.isFinite(v)) return v;
  if (typeof v == "string") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return undefined;
};

export function quartermasterAdapter(baseUrl: string, name: string, signal?: AbortSignal): AgentServiceAdapter {
  const base = baseUrl.replace(/\/+$/, "");

  async function req<T>(method: string, path: string, json?: unknown): Promise<{ status: number; body: T }> {
    const r = await fetch(`${base}${path}`, {
      method,
      signal: AbortSignal.any([AbortSignal.timeout(ANSWER_MS), ...(signal ? [signal] : [])]),
      credentials: "include",
      ...(json === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(json) }),
    });
    const body = (await r.json().catch(() => ({}))) as T;
    return { status: r.status, body };
  }

  const reasonOf = (b: unknown, status: number) => {
    const o = (b ?? {}) as { message?: unknown; reason?: unknown; error?: unknown };
    return String(o.message ?? o.reason ?? o.error ?? `${name} answered ${status}`);
  };

  function turnResult(r: { status: number; body: QmTurn } | null): AgentServiceStartResult {
    if (!r || r.status >= 500 || (r.status < 300 && !r.body?.status))
      return { ok: false, unconfirmed: true, reason: `Couldn't reach ${name}` };
    if (r.status == 401) return { ok: false, reason: `Sign in to ${name}, then try again`, unauthorized: true };
    if (r.status >= 300) return { ok: false, reason: reasonOf(r.body, r.status) };
    // (Its mark is the time that it got there, in ms, with a number after it.)
    const ts = r.body.steered && r.body.steerTs;
    if (r.body.status == "queued" && r.body.runId)
      return { ok: true, runId: r.body.runId, ...(ts ? { steer: { ts, at: Number.parseInt(ts) || 0 } } : {}) };
    return { ok: true, events: qmConnectionFinder(base)(qmTurnToServiceEvents(r.body)) };
  }

  return {
    kind: "quartermaster",
    baseUrl: base,
    name,

    async identify(): Promise<AgentServiceIdentity> {
      const me = await req<{ user?: string; displayName?: string; loginUrl?: string }>("GET", "/me").catch(() => null);
      if (!me) return { ok: false, reason: `Couldn't reach ${name}`, unreachable: true };
      if (me.status == 401) {
        const at = me.body.loginUrl?.startsWith("/") ? me.body.loginUrl : "/auth/login";
        return { ok: false, reason: `You are not signed in to ${name}`, signInUrl: `${base}${at}` };
      }
      if (me.status != 200 || !me.body.user) return { ok: false, reason: reasonOf(me.body, me.status) };
      return { ok: true, user: me.body.user, ...(me.body.displayName ? { displayName: me.body.displayName } : {}) };
    },

    async listRuns(limit = 20): Promise<AgentServiceThreadSummary[]> {
      const r = await req<{ sessions?: QmSessionRow[] }>("GET", "/api/sessions").catch(() => null);
      if (!r || r.status != 200 || !Array.isArray(r.body.sessions)) return [];
      const out: AgentServiceThreadSummary[] = [];
      for (const s of r.body.sessions) {
        if (!s?.id || !s.threadRef) continue;
        out.push({
          id: s.id,
          threadRef: s.threadRef,
          ...(s.title ? { title: s.title } : {}),
          ...(timestampOf(s.updatedAt ?? s.createdAt) != null ? { updatedAt: timestampOf(s.updatedAt ?? s.createdAt) } : {}),
        });
        if (out.length >= limit) break;
      }
      return out;
    },

    async loadThread(threadRef: string): Promise<AgentServiceThreadState> {
      const q = new URLSearchParams({ threadRef });
      const [row, active] = await Promise.all([
        req<{ session?: { id?: string } }>("GET", `/api/sessions/row?${q}`).catch(() => null),
        req<{ runId?: string | null }>("GET", `/api/runs/active?${q}`).catch(() => null),
      ]);
      const sessionId = row?.status == 200 ? row.body.session?.id : undefined;
      const [detail, approvalsRes] = sessionId
        ? await Promise.all([
            req<{ items?: QmItem[] }>("GET", `/api/sessions/${encodeURIComponent(sessionId)}?tailTurns=30`).catch(() => null),
            req<{ approvals?: AgentServiceApproval[] }>("GET", `/api/sessions/${encodeURIComponent(sessionId)}/approvals`).catch(
              () => null
            ),
          ])
        : [null, null];
      const entries = detail?.status == 200 && Array.isArray(detail.body.items) ? detail.body.items : [];
      const pendingApprovals = approvalsRes?.status == 200 && Array.isArray(approvalsRes.body.approvals) ? approvalsRes.body.approvals : [];
      const activeRunId = active?.status == 200 && active.body.runId ? active.body.runId : null;
      return {
        items: qmHistoryToLogItems(entries, pendingApprovals),
        activeRunId,
        said: entries.flatMap((it) => (activeRunId && it.turnId == activeRunId && it.kind == "AgentMessage" && it.text ? [it.text] : [])),
        heard: qmHeard(entries),
        connections: activeRunId ? [] : qmHistoryConnections(base, entries),
      };
    },

    async startRun(input: AgentServiceStartInput): Promise<AgentServiceStartResult> {
      const r = await req<QmTurn>("POST", "/api/turn", {
        text: input.text,
        threadRef: input.threadRef,
        midTurn: "steer",
        // A message instead of an answer is a no, as with Erga's own agent (agents/turn.ts). Else it isn't kept.
        declinePendingApprovals: true,
        idempotencyKey: input.idempotencyKey,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        surfaceBriefing: serviceBriefing(input.origin, input.page, input.connector),
      }).catch(() => null);
      if (r?.body.status == "pending_approval") return { ok: false, reason: reasonOf(r.body, r.status) };
      return turnResult(r);
    },

    streamRun(runId, onEvent, onLost, onLink): AgentServiceStream {
      const path = `/api/runs/${encodeURIComponent(runId)}`;
      const withConnections = qmConnectionFinder(base);
      let ended = false;
      let es: EventSource;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let tries = 0;
      let up = true;
      const link = (now: boolean) => {
        if (now != up) onLink(now);
        up = now;
      };
      const stop = () => {
        ended = true;
        clearTimeout(timer);
        es.close();
      };
      const hear = (events: readonly AgentServiceEvent[]) => {
        for (const ev of withConnections(events)) {
          if (ended) return;
          if (ev.type == "RUN_FINISHED" || ev.type == "RUN_ERROR") stop();
          onEvent(ev);
        }
      };
      const open = () => {
        es = new EventSource(`${base}${path}/events`, { withCredentials: true });
        es.onmessage = (m) => {
          if (ended) return;
          tries = 0;
          link(true);
          let ev: QmEvent;
          try {
            ev = JSON.parse(m.data);
          } catch {
            return; // not an event of ours
          }
          hear(qmEventToServiceEvents(ev, runId));
        };
        // (The browser connects again by itself, unless the service answered with an error: then this does.)
        es.onerror = () => {
          if (ended) return;
          link(false);
          if (es.readyState == EventSource.CLOSED) void again();
        };
      };
      const again = async () => {
        const r = await req<QmSnapshot>("GET", path).catch(() => null);
        if (ended) return;
        if (r?.status == 200) hear(qmSnapshotToServiceEvents(r.body, runId));
        else if (r && [401, 403, 404].includes(r.status)) {
          stop();
          return onLost(`Lost ${name}'s run. Its answer is in ${name}.`);
        }
        if (!ended) timer = setTimeout(open, backoff(tries++));
      };
      open();
      return { close: stop };
    },

    async sendReply(requestId: string, approved: boolean, idempotencyKey: string): Promise<AgentServiceStartResult> {
      const r = await req<QmTurn>("POST", `/api/approvals/${encodeURIComponent(requestId)}`, {
        approved,
        idempotencyKey,
      }).catch(() => null);
      return turnResult(r);
    },

    async cancelRun(runId: string): Promise<boolean> {
      const r = await req("POST", `/api/runs/${encodeURIComponent(runId)}/signal`, { kind: "abort" }).catch(() => null);
      // (409: the run is over.)
      return !!r && (r.status < 300 || r.status == 409);
    },
  };
}
