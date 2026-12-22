// A script may draw the label again at any time. Start on the element the person presses,
// and resolve its name against the current file on every input, including after an outside edit.
//
// A press on a control (a button, a link, a tab) is the page's: the control runs, and a pencil at its corner, or F2,
// edits its label. The blue line around the label says that the control does not run meanwhile. Any other phrase is
// text like the text around it: a click edits it, and nothing marks it.
import { followMod, historyKey } from "../../shared/browser/app-keys";
import { CARD, KEPT, LOOK } from "../../shared/browser/look";
import { phraseChange, phrases } from "../../contracts/page/copy";
import { CONTROL_ROLE, type ElementNode } from "../../shared/manuscript";
import type { Page } from "./page";
import type { Mirror } from "./mirror";
import { watchMoves } from "./moves";
import { ICON, svg } from "./comments-look";

const CONTROL = `button, summary, label, a[href], ${CONTROL_ROLE}`;
const BOX = "[data-erga-phrase]";
const STYLE = `
[data-copy-key]:not(:is(${CONTROL}), :is(${CONTROL}) *), ${BOX} { cursor: text; }
:is(${CONTROL}) [data-copy-key]:has(${BOX}), :is(${CONTROL})[data-copy-key]:has(${BOX}) { outline: 2px solid var(--erga-caret, Highlight); outline-offset: 2px; }
${BOX} { display: inline-block; min-width: 1ch; max-width: 100%; outline: none; white-space: pre-wrap; overflow-wrap: anywhere; caret-color: currentColor; user-select: text; }
`;

/** The pencil's side, and how far it is in over its control's top right corner: most of it is outside. */
const PEN = 26,
  OVER = 9;
const PEN_HTML = `<style>:host { all: initial; position: absolute; z-index: 2147483645; width: ${PEN}px; height: ${PEN}px; }
:host([hidden]) { display: none; }
${LOOK}
${CARD}
.card { position: relative; display: grid; place-items: center; width: 100%; height: 100%; box-sizing: border-box; padding: 0; border-radius: 8px; color: var(--chrome-hover); cursor: pointer; }
.card:hover { color: var(--caret); }
svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
@media (pointer: coarse) { .card::after { content: ""; position: absolute; inset: -9px -9px -2px -2px; } }
</style><div class="c" style="height:100%"><button type="button" class="card" tabindex="-1" aria-label="Edit label (F2)" title="Edit label  F2">${svg(ICON.pen)}</button></div>`;

/** The control that `from` is in. A link in the page's prose is text: a click there puts the caret, as in any link. */
function controlOf(from: Element | null): Element | null {
  const control = from?.closest?.(CONTROL);
  if (control?.localName != "a") return control ?? null;
  // (Not isContentEditable: the body is not editable while another label, or a control, has the keys.)
  return control.closest("[contenteditable]")?.getAttribute("contenteditable") == "false" ? control : null;
}

/** The phrase's element that `from` is in, or the first one of its control; null outside a control. */
function controlLabel(from: Element | null): Element | null {
  const control = controlOf(from);
  return control ? (from!.closest("[data-copy-key]") ?? control.querySelector("[data-copy-key]")) : null;
}

/** The page's single inert phrase block, still bound to its original script and showing its exact source. */
function copyBlock(mirror: Mirror, src: string): ElementNode | null {
  const blocks = mirror.doc.querySelectorAll("script[data-copy]");
  if (blocks.length != 1) return null;
  const live = blocks[0];
  const node = mirror.sourceOf(live);
  if (
    node?.kind != "element" ||
    node.tag != "script" ||
    live.getAttribute("type")?.toLowerCase() != "application/json" ||
    live.textContent != src.slice(node.openTo, node.closeFrom)
  )
    return null;
  const attrs = mirror.attrsOf(src.slice(node.from, node.openTo), node.tag);
  return attrs?.has("data-copy") && attrs.get("type")?.toLowerCase() == "application/json" ? node : null;
}

function lookup(page: Page, label: Element) {
  const h = page.host;
  const key = label.getAttribute("data-copy-key");
  if (!key?.trim()) return "The data-copy-key name is missing.";
  for (const other of h.doc!.querySelectorAll("[data-copy-key]"))
    if (other != label && other.getAttribute("data-copy-key") == key) return `Two elements use the name “${key}”.`;
  const block = page.upToDate && page.core.mirror && copyBlock(page.core.mirror, h.src());
  if (!block) return "Use one application/json script marked data-copy on this page.";
  const text = h.src().slice(block.openTo, block.closeFrom);
  const entries = phrases(text);
  if (typeof entries == "string") return entries;
  const phrase = entries.get(key);
  if (!phrase) return `The name “${key}” is missing from data-copy.`;
  return { phrase, start: block.openTo, key };
}

export function bindPhrases(page: Page) {
  const h = page.host;
  const doc = h.doc!;
  const mirror = page.core.mirror;
  if (!mirror) return;
  const style = doc.createElement("style");
  style.setAttribute("data-erga", "phrases");
  style.textContent = STYLE;
  (doc.head ?? doc.documentElement).append(style);
  mirror.planCopy = (target, src, text) => {
    if (copyBlock(mirror, src) != target) return null;
    const labels: [Element, string][] = [];
    const before = phrases(src.slice(target.openTo, target.closeFrom));
    const after = phrases(text);
    // Let the page's script handle a change of shape. A stale label could overwrite a restored key.
    if (typeof before == "string" || typeof after == "string" || before.size != after.size) return null;
    for (const key of before.keys()) if (!after.has(key)) return null;
    for (const label of doc.querySelectorAll("[data-copy-key]")) {
      const key = label.getAttribute("data-copy-key")!;
      const value = after.get(key)?.value;
      const old = before.get(key)?.value;
      if (value == null || value == old) continue;
      const box = label.querySelector("[data-erga-phrase]") ?? label;
      if (box == label && label.firstElementChild) continue;
      if (box.textContent == old) labels.push([box, value]);
    }
    return () => {
      for (const [box, value] of labels) {
        box.textContent = value;
        if (box == doc.activeElement) toEnd(box);
      }
    };
  };
  h.onCleanup(() => {
    style.remove();
    delete mirror.planCopy;
  });
  const notice = (reason: string) => h.config.onNotice?.(`Can’t save this phrase. ${reason}`);
  // A press that ended outside the label may never have focused the box.
  let finish: (() => void) | undefined;
  h.onCleanup(() => finish?.());
  const toEnd = (box: Element) => doc.getSelection()?.collapse(box, box.childNodes.length);
  function press(e: Event) {
    const target = e.target as Element;
    const control = controlOf(target),
      label = target?.closest?.("[data-copy-key]");
    if (h.readOnly || h.rendering || (e as MouseEvent).button) return;
    // While one label of a control is edited, the control is text: a press on another of its labels edits that one.
    const editing = control?.querySelector<HTMLElement>(BOX);
    const current = label ? label.querySelector<HTMLElement>(BOX) : editing;
    if (!current && (!label || e.type == "mousedown" || (control && !editing))) return;
    if (e.type == "click") {
      e.preventDefault();
      e.stopPropagation();
    }
    if (!current) return open(label!, e.type == "click");
    // A press beside the words, on their own control: they keep the keys, and the control does not run.
    if (e.type == "mousedown" && control && !current.contains(target)) e.preventDefault();
    if (e.type == "click" && (doc.activeElement != current || !current.contains(doc.getSelection()?.anchorNode ?? null))) {
      current.focus();
      toEnd(current);
    }
  }
  /** Makes the label's words a box to type in. With `focus`, it takes the keys, or a notice says why it can't open. */
  function open(label: Element, focus: boolean) {
    finish?.();
    const found = lookup(page, label);
    if (typeof found == "string" || label.childElementCount || label.textContent != found.phrase.value) {
      if (focus) notice(typeof found == "string" ? found : "The displayed words don’t match the plain text in data-copy.");
      return;
    }
    // Entering the label is a caret move. Separate this typing run from the previous one
    // without moving the last prose selection into the script.
    h.setSelection(h.state.selection);
    h.editable(false);
    const box = doc.createElement("span");
    box.setAttribute("data-erga-phrase", "");
    box.setAttribute("contenteditable", "plaintext-only");
    box.setAttribute("spellcheck", "false");
    box.setAttribute("role", "textbox");
    box.setAttribute("aria-label", found.key);
    let saved = found.phrase.value;
    box.textContent = saved;
    const own = label.getAttribute("contenteditable");
    label.setAttribute("contenteditable", "false");
    label.replaceChildren(box);
    const close = () => {
      finish = undefined;
      box.removeEventListener("blur", close);
      if (box.parentElement == label) label.textContent = box.textContent;
      if (own == null) label.removeAttribute("contenteditable");
      else label.setAttribute("contenteditable", own);
    };
    finish = close;
    box.addEventListener("blur", close);
    box.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.isComposing) return;
      // Mobile Chrome can extend Select All outside the button, leaving the keys nowhere to go.
      if (followMod(ev) && ev.key.toLowerCase() == "a") {
        ev.preventDefault();
        doc.getSelection()?.selectAllChildren(box);
        return;
      }
      const key = historyKey(ev);
      if (key || ev.key == "Enter" || ev.key == "Escape") {
        ev.preventDefault();
        if (key) h[key]();
        else box.blur();
      }
    });
    box.addEventListener("beforeinput", (ev) => {
      if (h.readOnly || h.rendering) return ev.preventDefault();
      // Undo or a change from elsewhere may have updated the label since the previous input.
      saved = box.textContent;
      if (ev.inputType == "historyUndo" || ev.inputType == "historyRedo") {
        ev.preventDefault();
        if (ev.inputType == "historyUndo") h.undo();
        else h.redo();
      }
      if (ev.inputType == "insertParagraph" || ev.inputType == "insertLineBreak") {
        ev.preventDefault();
        box.blur();
      }
    });
    box.addEventListener("input", (ev) => {
      ev.stopPropagation();
      if (finish != close) return;
      const changed = "The page changed while you were typing.";
      const now = label.isConnected && box.parentElement == label ? lookup(page, label) : changed;
      // A remote edit between beforeinput and input takes precedence over typing based on the old words.
      if (typeof now == "string" || now.key != found.key || now.phrase.value != saved || h.readOnly || h.rendering) {
        box.textContent = typeof now == "string" ? saved : now.phrase.value;
        close();
        notice(typeof now == "string" ? now : changed);
        return;
      }
      const changes = phraseChange(now.start, now.phrase, box.textContent);
      if (changes) h.dispatch({ changes, userEvent: "input.type.phrase" }, "type");
      saved = box.textContent;
    });
    if (!focus) return;
    box.focus();
    toEnd(box);
  }
  for (const type of ["pointerdown", "mousedown", "click"]) h.onCleanup(h.listenAsEditor(doc, type, press, true));
  return pencil(page, (label) => {
    if (!h.readOnly && !h.rendering) open(label, true);
  });
}

/** The pencil at the corner of the control that is pointed at, tapped or focused: a press on it, or F2 while it shows, edits its label. */
function pencil(page: Page, edit: (label: Element) => void) {
  const h = page.host,
    doc = h.doc!,
    win = doc.defaultView as Window & typeof globalThis;
  const host = doc.createElement("erga-label");
  host.hidden = true;
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = PEN_HTML;
  doc.documentElement.append(host);
  let label: Element | null = null,
    queued = false;
  /** The label on the page now: the page's script may have drawn it again. */
  const current = () => {
    const key = label?.getAttribute("data-copy-key");
    if (label && !label.isConnected)
      label = [...doc.querySelectorAll("[data-copy-key]")].find((el) => el.getAttribute("data-copy-key") == key) ?? null;
    return label;
  };
  const place = () => {
    queued = false;
    const control = controlOf(current()),
      at = control?.getBoundingClientRect();
    host.hidden = !at?.width || h.readOnly || !!control!.querySelector(BOX);
    if (host.hidden) return;
    host.style.left = `${Math.min(at!.right - OVER, doc.documentElement.clientWidth - PEN - 2) + win.scrollX}px`;
    host.style.top = `${Math.max(at!.top + OVER - PEN, 2) + win.scrollY}px`;
  };
  const queue = () => {
    if (queued || !label) return;
    queued = true;
    win.requestAnimationFrame(place);
  };
  const show = (e: Event) => {
    // A finger points at nothing: its tap, the click, brings the pencil.
    if (e.target == host || (e.type == "pointerover" && (e as PointerEvent).pointerType == "touch")) return;
    label = controlLabel(e.target as Element) ?? controlLabel(doc.activeElement);
    if (label) queue();
    else host.hidden = true;
  };
  for (const type of ["pointerover", "focusin", "click"]) h.onCleanup(h.listenAsEditor(doc, type, show, true));
  h.onCleanup(watchMoves(doc, win, queue));
  h.onCleanup(
    h.listenAsEditor(
      doc,
      "keydown",
      (e) => {
        if ((e as KeyboardEvent).key != "F2") return;
        const at = controlLabel(e.target as Element) ?? (host.hidden ? null : current());
        if (!at || at.querySelector(BOX)) return;
        e.preventDefault();
        e.stopPropagation();
        host.hidden = true;
        edit(at);
      },
      true
    )
  );
  for (const type of KEPT) host.addEventListener(type, (e) => e.stopPropagation());
  // The keys stay where they are until the label has them.
  host.addEventListener("mousedown", (e) => e.preventDefault());
  host.addEventListener("click", () => {
    host.hidden = true;
    const at = current();
    if (at) edit(at);
  });
  h.onCleanup(() => host.remove());
  return { dark: (on: boolean) => void root.querySelector(".c")!.classList.toggle("dark", on) };
}
