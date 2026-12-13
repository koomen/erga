// Every control's label (client/inline/tip.css) hangs centred under its control. One that would cross the edge of its
// room moves in, to 8px from it: its room is the window, or the box around it that cuts off what overflows (the agent's
// pane). Measured as the pointer or the keys reach the control, set as --tip-shift for its CSS.

/** How far (px) a label `width` wide, centred at `centre`, moves to keep 8px from both sides of a room from `left` to `right`. */
export function tipShift(centre: number, width: number, left: number, right: number): number {
  const [from, to] = [centre - width / 2, centre + width / 2];
  if (width + 16 >= right - left) return left + 8 - from;
  return from < left + 8 ? left + 8 - from : to > right - 8 ? right - 8 - to : 0;
}

/** Keeps the labels of the controls in `root` (the page, or a shadow root) inside their room. */
export function keepTipsInWindow(root: Document | ShadowRoot): void {
  const place = (e: Event) => {
    const el = (e.target as Element).closest?.<HTMLElement>("[data-tip]");
    if (!el) return;
    // The label: ::before on a face (its ::after widens it for a finger), ::after on the rest.
    const width = parseFloat(getComputedStyle(el, el.matches(".avatar, .agent-badge, .erga-account-btn") ? "::before" : "::after").width);
    if (!(width > 0)) return;
    let [left, right] = [0, document.documentElement.clientWidth];
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (getComputedStyle(p).overflowX == "visible") continue;
      const r = p.getBoundingClientRect();
      [left, right] = [Math.max(left, r.left), Math.min(right, r.right)];
    }
    const r = el.getBoundingClientRect();
    el.style.setProperty("--tip-shift", `${tipShift(r.left + r.width / 2, width, left, right)}px`);
  };
  root.addEventListener("pointerover", place, { passive: true });
  root.addEventListener("focusin", place);
}
