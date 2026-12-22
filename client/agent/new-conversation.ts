import { newAskStep, type NewAsk, type NewAskEvent } from "../common/agent-panel";

export function mountNewConversation(input: HTMLTextAreaElement, question: () => string, start: () => void) {
  const $ = (id: string) => document.getElementById(id)!;
  // New conversation (the +, and the row of a service's menu): ask first, in a dialog over
  // the panel (#agent-ask), and says whether this one can be opened again. The focus stays in it: Enter on its button
  // starts it; Cancel, Esc, a click on the dimmed panel, or a click or the focus anywhere else keeps the conversation.
  const askEl = $("agent-ask"),
    resetBtn = $("agent-reset");
  let newAsk: NewAsk = "idle";
  function newConversation(ev: NewAskEvent) {
    const res = newAskStep(newAsk, ev);
    newAsk = res.state;
    askEl.hidden = newAsk == "idle";
    if (newAsk == "asking") {
      // (Only a service keeps a list, and only of the conversations that it has.)
      $("agent-ask-q").textContent = question();
      askEl.querySelector<HTMLElement>(".cancel")!.focus();
    }
    if (!res.start || resetBtn.hasAttribute("disabled")) return;
    start();
    // (A finger's tap opens no keyboard: the focus stays on the +, not in the question that went.)
    (matchMedia("(pointer: coarse)").matches ? resetBtn : input).focus();
  }
  function askNewConversation() {
    if (resetBtn.hasAttribute("disabled")) return;
    newConversation({ t: "new" });
  }
  resetBtn.addEventListener("click", askNewConversation);
  askEl.addEventListener("click", (e) => {
    const at = e.target as Element,
      button = at.closest("button");
    // (A click on the dimmed panel cancels; one in the dialog, off its buttons, does nothing.)
    if (!button && at != askEl) return;
    const go = !!button?.classList.contains("go");
    newConversation({ t: go ? "confirm" : "cancel" });
    if (!go) resetBtn.focus();
  });
  askEl.addEventListener("keydown", (e) => {
    if (e.key != "Tab") return;
    // The focus stays in the dialog: Tab goes from one of its two buttons to the other.
    e.preventDefault();
    askEl.querySelector<HTMLElement>(document.activeElement?.classList.contains("go") ? ".cancel" : ".go")!.focus();
  });
  for (const type of ["pointerdown", "focusin"])
    document.addEventListener(
      type,
      (e) => {
        if (newAsk == "asking" && !askEl.contains(e.target as Node)) newConversation({ t: "cancel" });
      },
      true
    );
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key != "Escape" || newAsk == "idle") return;
      // The question closes, not the panel (client/inline/agent-toggle.ts; the editor leaves it the key: client/shell/shortcuts.ts).
      e.preventDefault();
      e.stopPropagation();
      newConversation({ t: "cancel" });
      resetBtn.focus();
    },
    true
  );
  return { ask: askNewConversation, cancel: () => newConversation({ t: "cancel" }) };
}
