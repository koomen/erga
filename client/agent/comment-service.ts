// Only the tab which saved a comment receives a request. The page never receives the request,
// the person's service configuration or an operation to send anything.
import type { ToolResult } from "../../contracts/tools/index";
import type { AgentState } from "../../contracts/http/agent";
import type { AgentNote } from "../../shared/attribution";
import { quartermasterConnect } from "../../shared/agent-service";
import { asUser } from "../common/tools";
import { asPerson, viaConnect } from "./service-connect";
import { createServiceAdapter, openServiceWindow } from "./service-panel";

type Request = NonNullable<ToolResult<"comment">["service"]>;

export async function askService(doc: string, thread: string, task: Request): Promise<AgentNote> {
  const unavailable = { reason: "check the agent connection and send a tagged reply when it’s ready" };
  const check = async () => {
    const signal = AbortSignal.timeout(15000);
    const res = await fetch(asUser("/api/agent?fresh&doc=" + encodeURIComponent(doc)), {
      signal,
      headers: { "x-erga-check": "pane", "x-erga-person": task.author },
    });
    if (!res.ok) return;
    const state: AgentState = await res.json();
    const cfg = state.service;
    if (!cfg || state.person?.toLowerCase() !== task.author || cfg.url !== task.address) return;
    const adapter = createServiceAdapter(cfg.kind, cfg.url, cfg.name, signal);
    const identity = asPerson(
      viaConnect(await adapter.identify(), quartermasterConnect(cfg.url, cfg.connector)),
      cfg.emails,
      cfg.name,
      cfg.url
    );
    return { adapter, identity, cfg };
  };
  const found = await check().catch(() => null);
  if (!found || !found.identity.ok) {
    const name = found?.cfg.name || "the agent";
    const signIn = found && !found.identity.ok && found.identity.signInUrl;
    const key = "comment-service-" + task.request;
    window.ergaAlerts?.raise(
      {
        key,
        kind: "error",
        source: "agent",
        title: "Comment saved",
        detail: `Connect ${name}, then ask again in a tagged reply.`,
        actions: [{ id: "check", label: signIn ? "Sign in" : "Check connection" }],
      },
      () => {
        if (signIn) openServiceWindow(signIn);
        else
          void check()
            .then((s) => {
              if (s?.identity.ok) window.ergaAlerts?.end(key, "Connected. Send a tagged reply to ask again.");
            })
            .catch(() => {});
      }
    );
    return unavailable;
  }
  const { adapter, identity, cfg } = found;
  const target = `web:${identity.user}:erga:${location.host}:${doc}:${thread}:${task.author}`;
  const result = await adapter
    .startRun({
      threadRef: target,
      text: task.text,
      page: task.context,
      origin: location.origin,
      connector: cfg.connector,
      idempotencyKey: target + ":" + task.request,
    })
    .catch(() => null);
  if (!result || (!result.ok && result.unconfirmed))
    return { message: "Delivery unconfirmed. Check the conversation before asking again." };
  if (!result.ok || ("events" in result && result.events.some((e) => e.type === "RUN_ERROR"))) return unavailable;
  return { message: `Sent to ${cfg.name}. Waiting for a reply here.` };
}
