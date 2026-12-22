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
//   POST /api/turn                    { text, threadRef, idempotencyKey, timezone, surfaceBriefing }
//   POST /api/runs/:id/signal         { kind: "abort" }
//   POST /api/approvals/:id           { approved, idempotencyKey }

import {
  qmConnectionFinder,
  qmKeychain,
  qmEventToServiceEvents,
  qmHistoryConnections,
  qmHistoryToLogItems,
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
      signal,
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
    if (r.body.status == "queued" && r.body.runId) return { ok: true, runId: r.body.runId };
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
        pendingApprovals,
        connections: activeRunId ? [] : qmHistoryConnections(base, entries),
      };
    },

    async startRun(input: AgentServiceStartInput): Promise<AgentServiceStartResult> {
      // A Keychain link identifies the MCP server even when its address is private or several servers offer Erga.
      const key = input.connect && qmKeychain(new URL(input.connect));
      const connector = key && /^[a-z][a-z0-9-]{1,39}$/.test(key) ? key : undefined;
      const r = await req<QmTurn>("POST", "/api/turn", {
        text: input.text,
        threadRef: input.threadRef,
        idempotencyKey: input.idempotencyKey,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        surfaceBriefing: serviceBriefing(input.origin, input.page, connector),
      }).catch(() => null);
      return turnResult(r);
    },

    streamRun(runId: string, onEvent: (ev: AgentServiceEvent) => void, onLost: (reason?: string) => void): AgentServiceStream {
      let ended = false;
      const withConnections = qmConnectionFinder(base);
      const es = new EventSource(`${base}/api/runs/${encodeURIComponent(runId)}/events`, { withCredentials: true });
      const stop = () => {
        ended = true;
        es.close();
      };
      es.onmessage = (m) => {
        if (ended) return;
        let raw: QmEvent;
        try {
          raw = JSON.parse(m.data) as QmEvent;
        } catch {
          return;
        }
        for (const ev of withConnections(qmEventToServiceEvents(raw, runId))) {
          onEvent(ev);
          if (ev.type == "RUN_FINISHED" || ev.type == "RUN_ERROR") {
            stop();
            break;
          }
        }
      };
      es.onerror = () => {
        if (ended || es.readyState != EventSource.CLOSED) return;
        stop();
        void req<QmSnapshot>("GET", `/api/runs/${encodeURIComponent(runId)}`).then(
          ({ body }) => {
            if (body.result || body.status == "done" || body.status == "failed") {
              for (const ev of withConnections(qmTurnToServiceEvents(body.result ?? { status: body.status }, runId))) onEvent(ev);
            } else onLost(`Lost ${name}'s run. Its answer is in ${name}.`);
          },
          () => onLost()
        );
      };
      return { close: stop };
    },

    async sendReply(requestId: string, approved: boolean, idempotencyKey: string): Promise<AgentServiceStartResult> {
      const r = await req<QmTurn>("POST", `/api/approvals/${encodeURIComponent(requestId)}`, {
        approved,
        idempotencyKey,
      }).catch(() => null);
      return turnResult(r);
    },

    async cancelRun(runId: string): Promise<void> {
      await req("POST", `/api/runs/${encodeURIComponent(runId)}/signal`, { kind: "abort" }).catch(() => {});
    },
  };
}
