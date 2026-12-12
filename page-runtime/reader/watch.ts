// Installed before the document's scripts. The shell gives this listener a private port. Never accept
// a request from the page's ordinary postMessage stream, a synthetic key, or a change to the DOM.
// Only the browser's input supplies added words. The page supplies untrusted context.
import type { WatchMap } from "../../contracts/page/reader";

export function watchTyping(shell: string, editing: () => boolean) {
  const positions = new Map<number, { offset: number; until: number }>();
  let send: ((data: unknown) => void) | null = null;
  const post = Function.call.bind(MessagePort.prototype.postMessage);
  const stop = Function.call.bind(Event.prototype.stopImmediatePropagation);
  const data = Function.call.bind(Object.getOwnPropertyDescriptor(InputEvent.prototype, "data")!.get!);
  window.addEventListener(
    "message",
    (e) => {
      if (!e.isTrusted || e.source !== parent || e.origin !== shell || e.data?.type !== "erga-watch") return;
      stop(e);
      positions.clear();
      const port = e.ports[0];
      send = port ? (value) => post(port, value) : null;
    },
    true
  );

  function record(added: string, target?: StaticRange) {
    const sel = getSelection();
    if (!send || !editing() || !sel?.rangeCount) return;
    const r = sel.getRangeAt(0).cloneRange();
    if (target) {
      r.setStart(target.startContainer, target.startOffset);
      r.setEnd(target.endContainer, target.endOffset);
    }
    const node = r.startContainer;
    const block = (node instanceof Element ? node : node.parentElement)?.closest("[data-erga-text]");
    if (!block || !block.contains(r.endContainer) || block.closest(".erga-locked,[contenteditable=false]")) return;
    const left = r.cloneRange(),
      right = r.cloneRange();
    // Exclude the selection from both sides. It belongs only in removed.
    left.collapse(true);
    right.collapse(false);
    left.setStart(block, 0);
    right.setEnd(block, block.childNodes.length);
    const blocks = document.querySelectorAll("[data-erga-text]");
    const line = Array.prototype.indexOf.call(blocks, block);
    // The first newline on the left and last on the right separate the neighboring blocks.
    const prev = blocks[line - 1]?.textContent?.slice(-600).replaceAll("\n", " ") ?? "";
    const next = blocks[line + 1]?.textContent?.slice(0, 600).replaceAll("\n", " ") ?? "";
    // The pane can hold a fragment for 60s after the pause and the check. Keep no text here.
    positions.set(line, { offset: left.toString().length + added.length, until: Date.now() + 70_000 });
    send({ line, before: prev + "\n" + left.toString(), removed: r.toString(), added, after: right.toString() + "\n" + next });
  }
  window.addEventListener(
    "keydown",
    (e) => {
      if (!send || !e.isTrusted || e.target !== document.body) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() == "z" && editing()) undo();
    },
    true
  );
  window.addEventListener(
    "beforeinput",
    (e) => {
      if (!send || !e.isTrusted || e.target !== document.body || e.isComposing) return;
      if (e.inputType == "historyUndo" || e.inputType == "historyRedo") return undo();
      if (e.inputType == "insertText" || e.inputType == "insertReplacementText" || e.inputType.startsWith("delete"))
        record((data(e) as string | null) ?? "", e.getTargetRanges()[0]);
    },
    true
  );
  window.addEventListener(
    "paste",
    (e) => {
      if (send && e.isTrusted && e.target === document.body) record(e.clipboardData?.getData("text/plain") ?? "");
    },
    true
  );
  window.addEventListener(
    "compositionend",
    (e) => {
      if (!send || !e.isTrusted || e.target !== document.body || !e.data) return;
      // The committed words already precede the caret. Reconstruct their insertion.
      const sel = getSelection();
      if (sel?.focusNode?.nodeType === Node.TEXT_NODE && sel.focusOffset >= e.data.length) {
        const node = sel.focusNode,
          end = sel.focusOffset;
        record(e.data, new StaticRange({ startContainer: node, startOffset: end - e.data.length, endContainer: node, endOffset: end }));
      }
    },
    true
  );

  function undo() {
    positions.clear();
    send?.("undo");
  }
  return (map: WatchMap) => {
    if (!send || !positions.size) return;
    const pending = [...positions]
      .filter(([, p]) => p.until > Date.now())
      .map(([from, { offset, until }]) => ({ from, offset, until, read: map(from, offset) }));
    positions.clear();
    return () => {
      const moves = pending.map(({ from, offset, until, read }) => {
        const to = read();
        if (to) positions.set(to.line, { offset: to.before.length - to.before.indexOf("\n") - 1, until });
        return { from, offset, to };
      });
      if (moves.length) send?.({ type: "moved", moves });
    };
  };
}
