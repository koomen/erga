// What the page's editor keeps of itself in this tab, for the page that loads in its place (a reload: its own, or the
// viewer's): frame.ts writes it as the page goes, and takes it as its editor starts. The page's first script reads
// its `focus` before that (page-runtime/reader/held-keys.ts: it holds the keys for the editor).

import type { pageAlerts } from "./alerts";
import type { HeldInput } from "../../contracts/page/editor";

export interface Carry {
  path: string;
  state: unknown;
  view: { pos: number; top: number } | null;
  held?: HeldInput[];
  focus?: boolean;
  /** Everything its replica held of the room (Collab.held), merged in case an edit hadn't reached it. */
  room?: { epoch: string; update: string } | null;
}

const key = () => `erga:carry:${location.pathname}`;

/** Whether the page before this one kept itself for the page at `path` (it's not taken). */
export function carrying(path: string): boolean {
  try {
    return (JSON.parse(sessionStorage.getItem(key()) ?? "null") as Carry | null)?.path == path;
  } catch {
    return false;
  }
}

/** What the page before this one kept, taken one time; null if it was not the page at `path`, or kept nothing. */
export function carried(path: string | undefined): Carry | null {
  try {
    const c = JSON.parse(sessionStorage.getItem(key()) ?? "null") as Carry | null;
    sessionStorage.removeItem(key());
    return c && c.path == path ? c : null;
  } catch {
    return null;
  }
}

/** Only replace the page once the browser has kept its text, selection and history. */
export function carry(c: Carry): boolean {
  try {
    sessionStorage.setItem(key(), JSON.stringify(c));
    return true;
  } catch {
    return false;
  }
}

/** While the replacement was loading, this page kept taking keys. If the longer snapshot no longer fits,
 * put just the extra keys in the new reader's queue, ahead of anything typed there. Both pages are up at
 * erga-leave. Only the same page in this tab on the same origin can share that queue. */
export function finishCarry(c: Carry, held: HeldInput[]): void {
  const saved = c.held?.length ?? 0;
  if (held.length <= saved || carry({ ...c, held })) return;
  for (let i = 0; i < parent.frames.length; i++) {
    const peer = parent.frames[i]!;
    try {
      if (peer === window || peer.location.pathname !== location.pathname || !peer.__ergaReader) continue;
      const queue: HeldInput[] = peer.__ergaReader.keys.held;
      queue.unshift(...held.slice(saved));
      return;
    } catch {
      // Other origins cannot read this page's keys.
    }
  }
}

/** A stale page can't replay queued input into the wrong text. Keep the typed characters selectable here,
 * out of the alert (which is logged), clipboard permissions and document source. */
export function reloadProblem(alerts: ReturnType<typeof pageAlerts>, readOnly: boolean, held: HeldInput[], full: boolean) {
  const text = readOnly
    ? held
        .map((k) =>
          "input" in k
            ? (k.data ?? "")
            : "click" in k || k.ctrl || k.meta
              ? ""
              : k.key === "Enter"
                ? "\n"
                : [...k.key].length === 1
                  ? k.key
                  : ""
        )
        .join("")
    : "";
  if (full || readOnly)
    alerts.raise(
      {
        key: "reload-stopped",
        kind: "error",
        source: "editor",
        title: full ? "This page stayed open" : "This page is out of date",
        detail: full
          ? "The browser couldn't store your edits for a refresh. Copy your text before leaving."
          : "Erga couldn't refresh the page to match the saved file. Reload to keep editing.",
        ...(text ? { actions: [{ id: "show", label: "Show typed text" }] } : {}),
      },
      (action) => {
        if (action !== "show" || !text) return;
        const box = document.createElement("dialog");
        box.setAttribute("data-erga-noedit", "");
        const field = document.createElement("textarea");
        field.setAttribute("aria-label", "Text typed during refresh");
        field.readOnly = true;
        field.value = text;
        const close = document.createElement("button");
        close.textContent = "Close";
        close.onclick = () => box.close();
        box.onclose = () => box.remove();
        box.append(field, close);
        document.body.append(box);
        box.showModal();
        field.select();
      }
    );
}
