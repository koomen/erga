// The agent's turn (agents/run.ts runs it): one state, and what each event does to it. No IO here: `next` answers
// the new state and the effects, and the loop does them.
//
//   idle      no run. A message starts one.
//   running   a run goes: the model's turns and their tool calls. A message steers it (the model has it next turn).
//   stopping  a new conversation was asked: the run ends after the tool call that runs now, never in the middle of
//             one. Then the conversation is forgotten, with every message sent meanwhile.
//   asking    the run ended at a tool call that needs the person's Approve (an operation's `asks`: a delete, a share
//             with anyone, an admin change). Approve runs the call and the run goes on; Deny or a new message closes
//             it unrun (the model hears so). A restart restores the question without approving it. The call that
//             waits, and the call the person approved (until it ran), are in the state: nowhere else.
//   resuming  a run that a restart cut off goes on from its last checkpoint (agents/checkpoint.ts). A message steers
//             the run that follows; a new conversation (`reset`) waits for the resume to end.
//
// The person has no Stop: a message is the way to change what a run does (it steers it), and a new conversation the
// way to end one.

export type Turn =
  | { readonly at: "idle" }
  /** `approved`: the tool call the person approved, until it ran: the only call that runs without its question. */
  | { readonly at: "running"; readonly approved?: string }
  | { readonly at: "stopping" }
  /** `id`: the tool call that waits for the person's answer. */
  | { readonly at: "asking"; readonly id: string }
  | { readonly at: "resuming"; readonly reset: boolean };

export const isApproved = (t: Turn, id: string) => t.at === "running" && t.approved === id;

export type TurnEvent =
  /** The person sent a message. */
  | { readonly e: "prompt" }
  /** A new conversation. */
  | { readonly e: "reset" }
  /** A restart cut a run off: go on with it. */
  | { readonly e: "resume" }
  | { readonly e: "restoreQuestion"; readonly id: string }
  /** The resume's work is done: whether the run goes on, and whether messages steer it. */
  | { readonly e: "resumed"; readonly going: boolean; readonly steered: boolean }
  /** The person's answer to the call `id` that waits for it: run it, or not. */
  | { readonly e: "approve"; readonly id: string }
  | { readonly e: "deny"; readonly id: string }
  /** The tool call `id` ran. */
  | { readonly e: "ran"; readonly id: string }
  /**
   * The run ended (done, failed or interrupted), and whether messages steer the next one. `asking`: it ended at this
   * tool call, which needs the person's Approve.
   */
  | { readonly e: "ended"; readonly steered: boolean; readonly asking?: string };

export type TurnEffect =
  /** The message steers the run: the model has it at its next turn. */
  | "steer"
  | "start"
  /** The messages that steer the run are no longer kept as waiting (the store's queue). */
  | "unqueue"
  /** The run ends after the tool call that runs now. */
  | "interrupt"
  /** The conversation is forgotten, with every message that waits. */
  | "clear"
  /** The call that waited, and the turn's calls after it, get a result that says they did not run. */
  | "deny";

export const IDLE: Turn = { at: "idle" };
const RUNNING: Turn = { at: "running" };

export function next(t: Turn, ev: TurnEvent): [Turn, TurnEffect[]] {
  switch (t.at) {
    case "idle":
      if (ev.e == "prompt") return [RUNNING, ["steer", "start"]];
      if (ev.e == "reset") return [t, ["clear"]];
      if (ev.e == "restoreQuestion") return [{ at: "asking", id: ev.id }, []];
      if (ev.e == "resume") return [{ at: "resuming", reset: false }, []];
      return [t, []];
    case "running":
      if (ev.e == "prompt") return [t, ["steer"]];
      if (ev.e == "reset") return [{ at: "stopping" }, ["unqueue", "interrupt"]];
      // The approved call ran: no call is approved now.
      if (ev.e == "ran") return isApproved(t, ev.id) ? [RUNNING, []] : [t, []];
      // A message that came as the run ended: a new run answers it.
      // A message that came before the question counts as the answer: no.
      if (ev.e == "ended" && ev.asking != null) return ev.steered ? [RUNNING, ["deny", "start"]] : [{ at: "asking", id: ev.asking }, []];
      if (ev.e == "ended") return ev.steered ? [RUNNING, ["start"]] : [IDLE, []];
      return [t, []];
    case "stopping":
      // (A message sent meanwhile goes with the conversation.)
      if (ev.e == "ended") return [IDLE, ["clear"]];
      return [t, []];
    case "asking":
      if (ev.e == "approve" && ev.id == t.id) return [{ at: "running", approved: t.id }, ["start"]];
      if (ev.e == "deny" && ev.id == t.id) return [RUNNING, ["deny", "start"]];
      if (ev.e == "prompt") return [RUNNING, ["deny", "steer", "start"]];
      if (ev.e == "reset") return [IDLE, ["clear"]];
      return [t, []];
    case "resuming":
      if (ev.e == "prompt") return [t, t.reset ? [] : ["steer"]];
      if (ev.e == "reset") return [{ at: "resuming", reset: true }, t.reset ? [] : ["unqueue"]];
      if (ev.e == "resumed") {
        if (t.reset) return [IDLE, ["clear"]];
        return ev.going || ev.steered ? [RUNNING, ["start"]] : [IDLE, []];
      }
      return [t, []];
  }
}
