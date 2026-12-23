// What a person sends a connected agent while it works. The message goes into the thread's log at once, below the
// agent's work, and says there what it waits for (contracts/http/agent-log.ts, Waiting). It never fails because the
// agent is busy: one that can take it gets it now; for any other, Erga keeps it and sends it when a call or the turn
// ends, or, if the agent went away meanwhile, when it is back. All that waits goes as one message, in the order sent.
// The next goes only after the agent answered for the last, so no message overtakes another. (Erga's own agent takes
// each one: agents/run.ts.)
//
// Never twice: a message whose answer was lost goes again only to the same bridge process, which knows its id and
// answers as it did (bridge/core/deliveries.ts). After a restart of the bridge, the log says that it is uncertain.
//
// `waitStep` decides. The log keeps the state, the table the messages with their files, so both outlive the object's
// sleep. `Waiting` does the IO.

import { waits, type Log, type LogEvent, type Waiting as At } from "../../contracts/http/agent-log.ts";
import type { ToBridge } from "../../contracts/bridge/protocol.ts";
import { parts, type ChatSql } from "../chat-store.ts";
import { bridgeKey } from "./bridge.ts";

type Prompt = Extract<ToBridge, { type: "prompt" }>;
export interface AgentThread {
  readonly login: string;
  readonly doc: string | null;
  readonly bridge: string;
  /** The bridge's own id for it. */
  readonly tid: string;
}

type WaitEvent =
  /** The agent may take a message now: a call or its turn ended, or a message came for an agent that takes them. */
  | { readonly on: "free" }
  /** The unanswered message went to an earlier connection. `kept`: of the same process, which knows what it was given. */
  | { readonly on: "back"; readonly kept: boolean }
  /** The bridge's answer for message `id`; `why` it didn't get there. */
  | { readonly on: "answer"; readonly id: string; readonly got: Got; readonly why?: string };
/** The agent has the message (`later`: and reads it later), works and doesn't take it now, can't take it, or may have it. */
type Got = "yes" | "later" | "busy" | "no" | "maybe";

type WaitEffect =
  /** Give the agent these, as one message with the last one's id. */
  | { readonly do: "send"; readonly ids: readonly string[] }
  | { readonly do: "mark"; readonly ids: readonly string[]; readonly at: "turn" | "step" }
  | { readonly do: "read"; readonly id: string }
  /** It waits no more, and `text` says what became of it. */
  | { readonly do: "lost"; readonly id: string; readonly text: string };

const UNCERTAIN = "The agent may not have your last message. Check before you send it again.";
const DROPPED = "The agent was disconnected before it got your last message.";

function waitStep(s: readonly { readonly id: string; readonly at: At }[], ev: WaitEvent): WaitEffect[] {
  const at = (at: At) => s.filter((m) => m.at == at).map((m) => m.id);
  const sent = at("sent"),
    last = sent.at(-1),
    kept = at("turn");
  const next: WaitEffect[] = kept.length ? [{ do: "send", ids: kept }] : [];
  if (last === undefined) return ev.on == "answer" ? [] : next;
  if (ev.on == "free") return [];
  if (ev.on == "back") return ev.kept ? [{ do: "send", ids: sent }] : [{ do: "lost", id: last, text: UNCERTAIN }, ...next];
  if (ev.id != last) return [];
  switch (ev.got) {
    case "yes":
      return [{ do: "read", id: last }, ...next];
    case "later":
      return [{ do: "mark", ids: sent, at: "step" }, ...next];
    case "maybe":
      return [{ do: "lost", id: last, text: UNCERTAIN }, ...next];
    case "no":
      return [{ do: "lost", id: last, text: `The agent didn't get your last message: ${ev.why || "it refused it"}.` }, ...next];
    // (The end of its call or its turn says when it is free.)
    case "busy":
      return [{ do: "mark", ids: sent, at: "turn" }];
  }
}

interface WaitingIO {
  log(t: AgentThread): Log;
  /** Puts the event in the thread's log, and tells the pages. */
  tell(t: AgentThread, ev: LogEvent): void;
  /** The bridge's connection now; `kept`: the process that connected before is still the one that runs. */
  socket(t: AgentThread): { readonly sockId: string; readonly kept?: boolean } | undefined;
  /** The agent whose thread this is now, and whether it takes a message during its turn; null: it is away, or on another one. */
  agent(t: AgentThread): { readonly steer?: boolean } | null;
  /** False: the bridge isn't there. */
  send(t: AgentThread, msg: Prompt): boolean;
}

export class Waiting {
  constructor(
    private readonly sql: ChatSql,
    private readonly io: WaitingIO
  ) {
    sql.exec(
      "CREATE TABLE IF NOT EXISTS bridge_waiting (thread TEXT NOT NULL, bridge TEXT NOT NULL, id TEXT NOT NULL, part INTEGER NOT NULL, body TEXT NOT NULL, sock TEXT, PRIMARY KEY (thread, id, part))"
    );
  }

  /** A message for an agent that works, or that others wait for. */
  add(t: AgentThread, user: Extract<LogEvent, { t: "user" }> & { id: string }, prompt: Prompt): void {
    this.sql.transaction(() => {
      for (const [p, body] of parts(JSON.stringify(prompt)).entries())
        this.sql.exec(
          "INSERT OR REPLACE INTO bridge_waiting (thread, bridge, id, part, body) VALUES (?, ?, ?, ?, ?)",
          key(t),
          bridgeKey(t.login, t.bridge),
          user.id,
          p,
          body
        );
    });
    this.io.tell(t, { ...user, waiting: "turn" });
    this.go(t, { on: "free" });
  }

  /** A bridge connected, or its agent may be free: each of its threads with a message that waits follows it. */
  bridge(login: string, bridge: string): void {
    for (const t of this.threads(login, bridge)) this.go(t, { on: "free" });
  }

  /** The bridge's answer for message `id`, also when the agent has begun another conversation on `doc`. */
  answer(login: string, bridge: string, doc: string | null, answer: Omit<Extract<WaitEvent, { on: "answer" }>, "on">): void {
    for (const t of this.threads(login, bridge)) if (t.doc == doc) this.go(t, { on: "answer", ...answer });
  }

  private threads(login: string, bridge: string): AgentThread[] {
    return this.sql
      .exec<{ thread: string }>("SELECT DISTINCT thread FROM bridge_waiting WHERE bridge = ?", bridgeKey(login, bridge))
      .map((r) => JSON.parse(r.thread) as AgentThread);
  }

  private go(t: AgentThread, ev: Exclude<WaitEvent, { on: "back" }>): void {
    const socket = this.io.socket(t);
    if (!socket) return;
    const agent = this.io.agent(t);
    const log = this.io.log(t);
    const s = log.items.flatMap((i) => (waits(i) && i.id ? [{ id: i.id, at: i.waiting! }] : []));
    const sent = this.sql.exec<{ sock: string }>(
      "SELECT sock FROM bridge_waiting WHERE thread = ? AND sock IS NOT NULL LIMIT 1",
      key(t)
    )[0];
    const earlier = ev.on == "free" && sent && sent.sock != socket.sockId;
    for (const fx of waitStep(s, earlier ? { on: "back", kept: !!socket.kept } : ev)) {
      if (fx.do == "send") {
        if (!agent || (log.busy && !agent.steer) || !this.io.send(t, this.prompt(t, fx.ids))) continue;
        for (const id of fx.ids) {
          this.sql.exec("UPDATE bridge_waiting SET sock = ? WHERE thread = ? AND id = ?", socket.sockId, key(t), id);
          this.io.tell(t, { t: "waits", id, waiting: "sent" });
        }
      } else if (fx.do == "mark" && (fx.at == "turn" || log.busy))
        for (const id of fx.ids) this.io.tell(t, { t: "waits", id, waiting: fx.at });
      else {
        this.io.tell(t, { t: "read", id: fx.do == "mark" ? fx.ids.at(-1)! : fx.id });
        if (fx.do == "lost") this.io.tell(t, { t: "error", text: fx.text });
      }
    }
    this.forget(t);
  }

  /** The person disconnected the agent: if it comes back, what it didn't get doesn't go to it. */
  drop(login: string, bridge: string): void {
    for (const t of this.threads(login, bridge)) {
      const all = this.io.log(t).items.filter(waits);
      const id = all.at(-1)?.id;
      const text = all.some((i) => i.waiting == "sent") ? UNCERTAIN : DROPPED;
      if (id) {
        this.io.tell(t, { t: "read", id });
        this.io.tell(t, { t: "error", text });
      }
      this.forget(t);
    }
  }

  /** Drops the kept messages that the agent has, or that a new conversation took away. */
  forget(t: AgentThread): void {
    const kept = new Set(this.io.log(t).items.flatMap((i) => (waits(i) && i.waiting != "step" ? [i.id] : [])));
    for (const { id } of this.sql.exec<{ id: string }>("SELECT DISTINCT id FROM bridge_waiting WHERE thread = ?", key(t)))
      if (!kept.has(id)) this.sql.exec("DELETE FROM bridge_waiting WHERE thread = ? AND id = ?", key(t), id);
  }

  private prompt(t: AgentThread, ids: readonly string[]): Prompt {
    const all = ids.map(
      (id) =>
        JSON.parse(
          this.sql
            .exec<{ body: string }>("SELECT body FROM bridge_waiting WHERE thread = ? AND id = ? ORDER BY part", key(t), id)
            .map((r) => r.body)
            .join("")
        ) as Prompt
    );
    const files = all.flatMap((p) => p.files ?? []);
    // Where the person was on the page: with several places, each names its message.
    const at = new Set(all.flatMap((p) => p.context ?? []));
    const each = all.flatMap((p) => (p.context ? [`With “${p.text.slice(0, 80)}”: ${p.context}`] : []));
    return {
      ...all.at(-1)!,
      text: all.map((p) => p.text).join("\n\n"),
      context: (at.size > 1 ? each.join("\n\n") : [...at][0]) ?? null,
      ...(files.length ? { files } : {}),
      steer: true,
    };
  }
}

const key = ({ login, doc, bridge, tid }: AgentThread) => JSON.stringify({ login, doc, bridge, tid });
