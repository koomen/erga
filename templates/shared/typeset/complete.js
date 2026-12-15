// complete.js: while someone types a reference in a source box of typeset.js (Typst: @smi), a small list of what the
// paper has to name there, its labels and its citations' keys. The arrows move in it, Enter or Tab or a press takes
// one, Escape closes it; every other key is typing, and the list follows it. It is no menu to open: it comes only
// with the typing, and nothing is lost when it is ignored.

/** The names to show for the typed start `word`: those that start with it first, then those that have it; 6 at most. */
export function matches(names, word) {
  const w = word.toLowerCase(),
    at = (n) => n.toLowerCase().indexOf(w);
  return [...names.filter((n) => at(n) == 0 && n != word), ...names.filter((n) => at(n) > 0)].slice(0, 6);
}

/**
 * Hears the source boxes (textarea.ta) under `root`. `ref(ta)`: the reference that the caret is in, { from, word }
 * (`from`: where its name starts in the box), or null. `names()`: what the paper has to name. `put(ta, text, caret)`:
 * the box's new text. Call it before any other hears the window's keys: the list's keys are its own.
 */
export function completion(root, { ref, names, put }) {
  const list = Object.assign(document.createElement("ul"), { className: "refs erga-pop", hidden: true });
  list.setAttribute("role", "listbox");
  let box = null,
    open = null,
    at = 0;
  const close = () => {
    list.hidden = true;
    list.remove();
    open = null;
  };
  /** A name takes the place of what is typed of it. (The box's new text is typing too: the list closes after it.) */
  const take = (name) => {
    const { from } = open,
      ta = box;
    put(ta, ta.value.slice(0, from) + name + ta.value.slice(ta.selectionStart), from + name.length);
    close();
    ta.focus();
  };
  const draw = () => {
    list.replaceChildren(
      ...open.items.map((name, i) => {
        const li = Object.assign(document.createElement("li"), { textContent: name });
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", String(i == at));
        return li;
      })
    );
  };
  /** The list for the box as it is now: under the caret's mark in the box's coloured text. */
  const look = (ta) => {
    const r = ta?.classList?.contains("ta") && ta.selectionStart == ta.selectionEnd ? ref(ta) : null,
      items = r ? matches(names(), r.word) : [],
      mark = ta?.parentNode?.querySelector(".mk");
    if (!items.length || !mark) return close();
    box = ta;
    open = { ...r, items };
    at = 0;
    draw();
    list.hidden = false;
    ta.parentNode.append(list);
    list.style.left = `${Math.min(mark.offsetLeft, Math.max(0, ta.offsetWidth - list.offsetWidth))}px`;
    list.style.top = `${mark.offsetTop + mark.offsetHeight + 4}px`;
  };
  root.addEventListener("input", (e) => look(e.target));
  root.addEventListener("focusout", close);
  root.addEventListener("pointerdown", (e) => {
    const li = e.target.closest?.(".refs li");
    if (!li) return close();
    e.preventDefault();
    take(li.textContent);
  });
  window.addEventListener(
    "keydown",
    (e) => {
      if (!open || e.isComposing) return;
      // (With Shift, ⌘, Ctrl or Alt, a key is not the list's: ⌘Enter, Shift+Tab.)
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return /^(Enter|Tab|Arrow)/.test(e.key) ? close() : undefined;
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (!step && !["Enter", "Tab", "Escape"].includes(e.key))
        return ["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key) ? close() : undefined;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key == "Escape") return close();
      if (!step) return take(open.items[at]);
      at = (at + step + open.items.length) % open.items.length;
      draw();
    },
    true
  );
}
