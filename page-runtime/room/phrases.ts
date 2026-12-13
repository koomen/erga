// A script may draw the label again at any time. Start on the element the person presses,
// and resolve its name against the current file on every input, including after an outside edit.
import { followMod, historyKey } from "../../shared/browser/app-keys";
import { phraseChange, phrases } from "../../contracts/page/copy";
import type { ElementNode } from "../../shared/manuscript";
import type { Page } from "./page";
import type { Mirror } from "./mirror";

const STYLE = `
[data-copy-key] { cursor: text; }
[data-copy-key]:hover { outline: 1px solid color-mix(in srgb, currentColor 45%, transparent); outline-offset: 2px; }
[data-copy-key]:focus-within { outline: 2px solid var(--erga-caret, Highlight); outline-offset: 2px; }
[data-erga-phrase] { display: inline-block; min-width: 1ch; max-width: 100%; outline: none; white-space: pre-wrap; overflow-wrap: anywhere; caret-color: currentColor; user-select: text; }
`;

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
        if (box == doc.activeElement) doc.getSelection()?.collapse(box, box.childNodes.length);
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
  function start(e: Event) {
    const label = (e.target as Element)?.closest?.("[data-copy-key]");
    if (!label || h.readOnly || h.rendering || (e as MouseEvent).button) return;
    if (e.type == "click") {
      e.preventDefault();
      e.stopPropagation();
    }
    const current = label.querySelector<HTMLElement>("[data-erga-phrase]");
    if (current) {
      if (e.type == "click" && (doc.activeElement != current || !current.contains(doc.getSelection()?.anchorNode ?? null))) {
        current.focus();
        doc.getSelection()?.collapse(current, current.childNodes.length);
      }
      return;
    }
    finish?.();
    const found = lookup(page, label);
    if (typeof found == "string" || label.childElementCount || label.textContent != found.phrase.value) {
      if (e.type == "click") notice(typeof found == "string" ? found : "The displayed words don’t match the plain text in data-copy.");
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
    if (e.type == "click") box.focus();
  }
  for (const type of ["pointerdown", "click"]) h.onCleanup(h.listenAsEditor(doc, type, start, true));
}
