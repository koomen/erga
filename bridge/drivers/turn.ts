// The turn of one ACP session (bridge/drivers/acp.ts runs it): one state, and what each event does to it. No IO
// here: `acpTurnStep` answers the new state and the effects, and the handle does them.
//
//   idle     no prompt is with the agent.
//   working  prompts are with the agent (`inFlight`): the first started the turn, and each later one steers it. The
//            turn ends when the last of them is answered, never before. `held`: prompts that the agent refused while
//            it worked; the first goes, alone, when the last prompt in flight is answered. An explicit pane steer
//            goes immediately even then. A refusal settles it with an error for the pane and never joins held.
//
// Trap: an agent may answer the first prompt's request the moment a second one comes, long before the turn ends
// (Antigravity does; Claude Code and Codex also work on after the first answer). So one answer never says that the
// turn ended: only the count does. Not one of the three refused a prompt during a turn: only the tests' agent does.

export type AcpTurn<P> =
  | { readonly at: "idle" }
  | { readonly at: "working"; readonly inFlight: number; readonly held: readonly P[]; readonly order: readonly P[] };

export type AcpTurnEvent<P> =
  /** A message from Erga. */
  | { readonly on: "prompt"; readonly prompt: P; readonly immediate?: boolean }
  /**
   * The agent answered a prompt's request. `error`: why it failed, or null. `alone`: no other prompt was in flight
   * when this one went. A prompt that fails and was not alone was refused because the agent worked.
   */
  | { readonly on: "answered"; readonly prompt: P; readonly error: string | null; readonly alone: boolean; readonly immediate?: boolean };

export type AcpTurnEffect<P> =
  | { readonly do: "send"; readonly prompt: P; readonly alone: boolean }
  | { readonly do: "busy"; readonly busy: boolean }
  /** The agent refused the prompt while it worked: the handle keeps it for the turn's end. */
  | { readonly do: "held" }
  | { readonly do: "error"; readonly text: string }
  /** The prompt is done with: answered, or failed. */
  | { readonly do: "settled"; readonly prompt: P; readonly error?: string }
  | { readonly do: "turn_done" };

export const ACP_IDLE = { at: "idle" } as const;

const withoutOne = <P>(xs: readonly P[], x: P): readonly P[] => {
  const i = xs.indexOf(x);
  return i < 0 ? xs : [...xs.slice(0, i), ...xs.slice(i + 1)];
};

const insertOrdered = <P>(held: readonly P[], p: P, order: readonly P[]): readonly P[] => {
  const idx = order.indexOf(p);
  if (idx < 0) return [...held, p];
  const at = held.findIndex((h) => order.indexOf(h) > idx);
  return at < 0 ? [...held, p] : [...held.slice(0, at), p, ...held.slice(at)];
};

export function acpTurnStep<P>(t: AcpTurn<P>, ev: AcpTurnEvent<P>): [AcpTurn<P>, AcpTurnEffect<P>[]] {
  if (ev.on == "prompt") {
    if (t.at == "idle")
      return [
        { at: "working", inFlight: 1, held: [], order: [ev.prompt] },
        [
          { do: "busy", busy: true },
          { do: "send", prompt: ev.prompt, alone: true },
        ],
      ];
    const order = [...t.order, ev.prompt];
    // After a prompt that waits, in the order sent.
    if (t.held.length && !ev.immediate) return [{ ...t, held: [...t.held, ev.prompt], order }, [{ do: "held" }]];
    return [{ ...t, inFlight: t.inFlight + 1, order }, [{ do: "send", prompt: ev.prompt, alone: false }]];
  }
  if (t.at == "idle") return [t, []];
  const retry = ev.error != null && !ev.alone && !ev.immediate;
  const order = retry ? t.order : withoutOne(t.order, ev.prompt);
  const held = retry ? insertOrdered(t.held, ev.prompt, order) : t.held;
  const effects: AcpTurnEffect<P>[] = [];
  if (retry) effects.push({ do: "held" });
  else if (ev.immediate && ev.error != null) effects.push({ do: "settled", prompt: ev.prompt, error: ev.error });
  else {
    if (ev.error != null) effects.push({ do: "error", text: ev.error });
    effects.push({ do: "settled", prompt: ev.prompt });
  }
  if (t.inFlight > 1) return [{ at: "working", inFlight: t.inFlight - 1, held, order }, effects];
  const [first, ...rest] = held;
  if (first !== undefined)
    return [{ at: "working", inFlight: 1, held: rest, order }, [...effects, { do: "send", prompt: first, alone: true }]];
  return [ACP_IDLE, [...effects, { do: "busy", busy: false }, { do: "turn_done" }]];
}
