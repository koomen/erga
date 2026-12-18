// A message the panel sent, from the moment it shows (dimmed) until the agent's transcript has it. Each message has
// the tab's own id (POST /api/agent's `id`), and the transcript's copy carries it: the panel matches the two by id,
// never by text (the server cuts a long message; two tabs may send the same words). agent-chat.ts keeps one state for
// each message and does what `sendStep` returns.

/**
 * - pending: on its way, dimmed;
 * - failed: "Not sent", with Try again;
 * - unconfirmed: a steer the agent may have taken, and hasn't said so in time: "Delivery unconfirmed", with no Try
 *   again (a resend could reach the agent twice); its copy in the transcript, if the agent takes it, takes its place;
 *   if the agent refuses it late, failed;
 * - echoed: the transcript has it (its copy takes the dimmed one's place);
 * - dropped: a new conversation took a failed or unconfirmed one away.
 */
export type SendState = "pending" | "failed" | "unconfirmed" | "echoed" | "dropped";

export type SendEvent =
  /** The transcript has a message with this id: an event from the agent, or a conversation loaded. */
  | { t: "echo" }
  /** The server refused it, or didn't answer in time. */
  | { t: "fail"; reason: string }
  /** A steer: neither the agent nor the server said in time whether the agent has it. */
  | { t: "unconfirmed" }
  /** Try again: the same message, with the same id. */
  | { t: "retry" }
  /** A new conversation. */
  | { t: "reset" };

/** What the panel does: take the dimmed message away, say "Not sent" or "Delivery unconfirmed", or send it again. */
export type SendEffect = { t: "remove" } | { t: "show-failed"; reason: string } | { t: "show-unconfirmed" } | { t: "resend" } | null;

/**
 * What POST /api/agent's answer (`res`, or the error of a request that got none; `body`, its JSON) is for the message:
 * none when it went. A steer unanswered in time, the server's wait or the tab's own, may still be the agent's.
 */
export function postAnswer(
  steer: boolean,
  res: Response | Error,
  body: { unconfirmed?: boolean; reason?: string } | null
): SendEvent | null {
  if (res instanceof Response) {
    if (steer && res.ok && body?.unconfirmed === true) return { t: "unconfirmed" };
    return res.ok ? null : { t: "fail", reason: body?.reason ?? `the server answered ${res.status}` };
  }
  if (steer && res.name == "TimeoutError") return { t: "unconfirmed" };
  return { t: "fail", reason: res.name == "TimeoutError" ? "the server didn't answer in time" : "the server didn't answer" };
}

/**
 * The server's `steer-refused` event (an unconfirmed steer, refused late) for the conversation this pane shows: its
 * message's id and why it is Not sent; null for any other event, or one for another conversation.
 */
export function steerRefusal(
  m: { type?: string; id?: string; thread?: string | null; reason?: string },
  activeThread: string | null
): { id: string; reason: string } | null {
  if (m.type != "steer-refused" || !m.id || m.thread != activeThread) return null;
  return { id: m.id, reason: m.reason ?? "the agent refused it" };
}

export function sendStep(s: SendState, ev: SendEvent): { state: SendState; effect: SendEffect } {
  const stay = { state: s, effect: null };
  switch (s) {
    case "pending":
      if (ev.t == "echo") return { state: "echoed", effect: { t: "remove" } };
      if (ev.t == "fail") return { state: "failed", effect: { t: "show-failed", reason: ev.reason } };
      if (ev.t == "unconfirmed") return { state: "unconfirmed", effect: { t: "show-unconfirmed" } };
      // (A message on its way goes into the new conversation.)
      return stay;
    case "unconfirmed":
      // The agent took it after all (its late receipt): its copy is in the transcript.
      if (ev.t == "echo") return { state: "echoed", effect: { t: "remove" } };
      // The agent refused it after all (late): Not sent, and Try again is safe now.
      if (ev.t == "fail") return { state: "failed", effect: { t: "show-failed", reason: ev.reason } };
      if (ev.t == "reset") return { state: "dropped", effect: { t: "remove" } };
      return stay;
    case "failed":
      // An answer after the time ran out: it got there after all, and Try again goes.
      if (ev.t == "echo") return { state: "echoed", effect: { t: "remove" } };
      if (ev.t == "retry") return { state: "pending", effect: { t: "resend" } };
      if (ev.t == "reset") return { state: "dropped", effect: { t: "remove" } };
      return stay;
    case "echoed":
    case "dropped":
      return stay;
  }
}
