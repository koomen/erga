// "@agent" typed in the page's text, in the window around the page: the one state of what the page asks to send
// (agent-tag.ts draws it and does its IO). The page says a tag's request (page-runtime/room/agent-tag.ts); its own
// scripts could say the same, with any words. What the person types comes here apart, from the browser's own input
// events on a port that the page's scripts can't reach (page-runtime/reader/typed.ts): a request goes by itself only
// when it is what the person's own keys ask, by the page's rule (shared/agent-tag.ts: a tag's line or its note, in
// what they typed), and one time. Any other waits for their click here, on a card that shows its words.
//
//   typed, erased --> the words the person typed, as they stand, a line for each run of keys (a new line, a click
//             or an arrow key ends a run; a character back takes the last one of the run; any other way to take
//             text out forgets them all: only the page knows what went)
//   offered --(what the person's keys ask)--> sent, as the person's comment; the typed words are used up
//           --(any other: words that were there before, pasted, changed in the middle, or a part of what they
//             typed)--> waiting, on the card; the card takes no click in its first READY_MS (a click meant for
//             the page under it must not say yes)
//   confirm --> every waiting request goes; the next one that the person's keys don't ask, asks again
//   dismiss, or another page in the frame --> none goes

import { tagScope, tagsIn } from "../../shared/agent-tag";

/** How long the card shows before its button counts. */
export const READY_MS = 600;

/** How much of what the person typed is kept: more than a request's length. */
const KEPT = 20_000;

/** A tag's request, as the page said it (contracts/page/messages.ts checked it). */
export interface Offer {
  id: number;
  anchor: { start: string; end: string };
  text: string;
}

export interface State {
  /** What the person typed in this page since a request of theirs went, as it stands: its last KEPT characters. */
  typed: string;
  /** The requests that wait for the person's click, the oldest first: the card shows the first. */
  waiting: Offer[];
  /** The card has shown long enough: its button counts. */
  ready: boolean;
  /** The number of the wait that counts. */
  n: number;
}

export type TagEvent =
  /** The person's keys put this text in. */
  | { type: "typed"; text: string }
  /** The person's key took text out: one character back, or more. */
  | { type: "erased"; much: "one" | "more" }
  | { type: "offered"; offer: Offer }
  | { type: "ready"; n: number }
  | { type: "confirm" }
  | { type: "dismiss" }
  /** Another page came in the frame. */
  | { type: "gone" };

export type Effect =
  | { do: "send"; offer: Offer }
  /** The page hears that request `id` didn't go. */
  | { do: "decline"; id: number }
  /** READY_MS; its end is `ready` with this n. */
  | { do: "wait"; n: number };

export const initial: State = { typed: "", waiting: [], ready: false, n: 0 };

/** (The editor shows a space at the caret as a no-break space, until the next letter.) */
const plain = (s: string) => s.replaceAll("\u00a0", " ");

/** What the person's own keys ask: each tag's request in what they typed. */
function asked(typed: string): string[] {
  const text = plain(typed);
  return tagsIn(text).flatMap((at) => {
    const q = tagScope(text, at).request;
    return q ? [text.slice(q.from, q.to)] : [];
  });
}

export function step(s: State, e: TagEvent): { state: State; effects: Effect[] } {
  const done = (state: State, effects: Effect[] = []) => ({ state, effects });
  switch (e.type) {
    case "typed":
      return done({ ...s, typed: (s.typed + e.text).slice(-KEPT) });
    case "erased":
      // (A character back at a run's start takes text that was there before: no key of the person's put it in.)
      return done({ ...s, typed: e.much == "one" && !s.typed.endsWith("\n") ? s.typed.slice(0, -1) : "" });
    case "offered":
      if (asked(s.typed).includes(plain(e.offer.text))) return done({ ...s, typed: "" }, [{ do: "send", offer: e.offer }]);
      if (s.waiting.length) return done({ ...s, waiting: [...s.waiting, e.offer] });
      return done({ ...s, waiting: [e.offer], ready: false, n: s.n + 1 }, [{ do: "wait", n: s.n + 1 }]);
    case "ready":
      return done(e.n == s.n && s.waiting.length ? { ...s, ready: true } : s);
    case "confirm":
      if (!s.ready || !s.waiting.length) return done(s);
      return done(
        { ...s, typed: "", waiting: [], ready: false },
        s.waiting.map((offer) => ({ do: "send" as const, offer }))
      );
    case "dismiss":
      return done(
        { ...s, waiting: [], ready: false },
        s.waiting.map((o) => ({ do: "decline" as const, id: o.id }))
      );
    case "gone":
      return done({ ...initial, n: s.n });
  }
}
