// Installed before the document's scripts, as watch.ts is. The shell gives this listener a private port, and it says
// there what the person types, from the browser's own input events alone: the page's scripts can't reach the port,
// and can't make such an event. By it the shell knows which words are the person's own (client/shell/agent-tag.ts):
// a line for each run of keys, which a new line, a click or an arrow key ends.

export function typedWords(shell: string, editing: () => boolean) {
  let send: ((data: unknown) => void) | null = null;
  const post = Function.call.bind(MessagePort.prototype.postMessage);
  const stop = Function.call.bind(Event.prototype.stopImmediatePropagation);
  const data = Function.call.bind(Object.getOwnPropertyDescriptor(InputEvent.prototype, "data")!.get!);
  window.addEventListener(
    "message",
    (e) => {
      if (!e.isTrusted || e.source !== parent || e.origin !== shell || e.data?.type !== "erga-typed") return;
      stop(e);
      const port = e.ports[0];
      send = port ? (value) => post(port, value) : null;
    },
    true
  );
  window.addEventListener(
    "beforeinput",
    (e) => {
      if (!send || !e.isTrusted || e.target !== document.body || e.isComposing || !editing()) return;
      // A key's text; a new line; one character back; any other way to take text out (a cut, an undo), of which only
      // the browser knows how much.
      if (e.inputType == "insertText" || e.inputType == "insertReplacementText") send({ typed: (data(e) as string | null) ?? "" });
      else if (e.inputType == "insertParagraph" || e.inputType == "insertLineBreak") send({ typed: "\n" });
      else if (/^(delete|history)/.test(e.inputType)) send({ erased: e.inputType == "deleteContentBackward" ? "one" : "more" });
    },
    true
  );
  // The caret goes elsewhere: the next keys are another run.
  window.addEventListener("pointerdown", (e) => void (send && e.isTrusted && send({ typed: "\n" })), true);
  window.addEventListener(
    "keydown",
    (e) => {
      if (!send || !e.isTrusted) return;
      // (Enter and an undo too: the editor takes them at the key, and the browser then says no change.)
      if (/^(Enter|Arrow|Home|End|Page)/.test(e.key)) send({ typed: "\n" });
      else if ((e.metaKey || e.ctrlKey) && !e.altKey && /^[zy]$/i.test(e.key)) send({ erased: "more" });
    },
    true
  );
  window.addEventListener(
    "compositionend",
    (e) => {
      if (send && e.isTrusted && e.target === document.body && e.data && editing()) send({ typed: e.data });
    },
    true
  );
}
