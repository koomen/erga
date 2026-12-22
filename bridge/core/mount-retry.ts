// A saved mount that did not come back after a restart (the room's state took over 15 s, the server was down): its
// state, and what each event does to it. Pure: the daemon (daemon-folders.ts, `retry`) keeps one per failing mount, and
// does the effects. Before, a failed mount was dropped from bindings.json and its folder stopped syncing without a
// word (2026-12-11).
//
//   none --failed--> failing 1 --failed--> failing 2 (its agents are told) --failed--> failing n ...
//        each one waits its turn of MOUNT_RETRY_MS (the last one again and again), then is tried again
//   failing --failed, gone (403, 404, 410: deleted, or no longer shared) the same as a gone answer at least the last
//        wait (60 s) before, with no other answer between--> none: forgotten, its agents told once, its folder's files
//        left where they are. A first gone answer is a failure like any: a server that starts answers 404 for a moment,
//        and one 404 must not forget a live document (the merger, 2026-12-11).
//   failing --mounted | unmounted--> none

/** The waits before a saved mount that failed is tried again: 5 s, 15 s, then each minute, for as long as it fails. */
export const MOUNT_RETRY_MS = [5_000, 15_000, 60_000];

/** The answers that say a document is gone or not open to this person: no try again brings it back. */
export const GONE = [403, 404, 410];

/** An answer of Erga's that refused a mount: `status` says whether it's GONE. */
export class Refused extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

export interface Failing {
  readonly tries: number;
  /** The last failure's message (at most 200 characters). */
  readonly why: string;
  /** The gone answer (403, 404, 410) of the tries since `at` (ms), all of them: one more, the last wait on, forgets it. */
  readonly gone?: { readonly status: number; readonly at: number };
}

export type RetryEvent =
  | { readonly on: "failed"; readonly error: unknown /** When (ms). */; readonly at: number }
  | { readonly on: "mounted" }
  | { readonly on: "unmounted" };

export type RetryEffect =
  /** Try it again after `after` ms. */
  | { readonly do: "retry"; readonly after: number }
  /** Say `text` to the agents on its document (an error line in their thread in the person's agent pane). */
  | { readonly do: "tell"; readonly text: string }
  /** It is not saved any more: write bindings.json without it. */
  | { readonly do: "forget"; readonly status: number };

export const GONE_TEXT =
  "Erga Bridge stopped syncing this document with its folder on this computer: this document is gone or no longer shared with you. The folder's files stay where they are.";

export function retryStep(
  s: Failing | null,
  ev: RetryEvent,
  waits: readonly number[] = MOUNT_RETRY_MS
): { state: Failing | null; effects: RetryEffect[] } {
  if (ev.on != "failed") return { state: null, effects: [] };
  const why = String(ev.error instanceof Error ? ev.error.message : ev.error).slice(0, 200);
  const status = ev.error instanceof Refused && GONE.includes(ev.error.status) ? ev.error.status : null;
  const since = status != null && s?.gone?.status == status ? s.gone.at : null;
  if (status != null && since != null && ev.at - since >= waits.at(-1)!)
    return {
      state: null,
      effects: [
        { do: "forget", status },
        { do: "tell", text: GONE_TEXT },
      ],
    };
  const gone = status == null ? {} : { gone: { status, at: since ?? ev.at } };
  const tries = (s?.tries ?? 0) + 1;
  const effects: RetryEffect[] = [{ do: "retry", after: waits[Math.min(tries, waits.length) - 1]! }];
  if (tries == 2) {
    const every = Math.round(waits.at(-1)! / 1000);
    effects.push({
      do: "tell",
      text: `Erga Bridge can't sync this document with its folder on this computer (${why}). It tries again every ${every} s; until then the folder's files are not up to date.`,
    });
  }
  return { state: { tries, why, ...gone }, effects };
}
