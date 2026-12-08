// The editor in the page, run as editor-state.ts decides: this sends it what happens (editing, full screen, initial
// sync), and tells the page when its mode changes. Yjs sync travels over the shell's relayed MessagePort with zero edit
// keys.

import { initial, step, type EditorEvent } from "./editor-state";
import type { Shell } from "./shell";

export function mountEditor(shell: Shell, editing: boolean, full: boolean) {
  let state = initial(editing, full);
  function send(e: EditorEvent) {
    const { state: next, effects } = step(state, e);
    state = next;
    if (effects.say) shell.page.say();
  }
  return {
    get state() {
      return state;
    },
    send,
  };
}

export type Editor = ReturnType<typeof mountEditor>;
