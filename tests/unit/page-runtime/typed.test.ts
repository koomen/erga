// What the person types, said to the window around the page on its private port (page-runtime/reader/typed.ts): from
// the browser's own events alone, and only on the port that the window itself gave.

import { expect, test } from "bun:test";
import { typedWords } from "../../../page-runtime/reader/typed.ts";

test("the person's keys go to the window's port: text, a new line for the end of a run, and what a key takes back; a script's events never", () => {
  const SHELL = "https://shell.example";
  const listeners: Record<string, ((e: object) => void)[]> = {};
  const said: unknown[] = [];
  const body = {},
    shell = {};
  // (The page's window, as far as the listener reads it: its own methods are the ones a real port and event have.)
  const env: Record<string, unknown> = {
    window: { addEventListener: (type: string, h: (e: object) => void) => void (listeners[type] ??= []).push(h) },
    parent: shell,
    document: { body },
    MessagePort: class {
      postMessage(this: { got: unknown[] }, v: unknown) {
        this.got.push(v);
      }
    },
    Event: class {
      stopImmediatePropagation(this: { stopped?: boolean }) {
        this.stopped = true;
      }
    },
    InputEvent: class {
      get data() {
        return (this as unknown as { text: string | null }).text;
      }
    },
  };
  const saved = Object.keys(env).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  for (const [k, value] of Object.entries(env)) Object.defineProperty(globalThis, k, { configurable: true, writable: true, value });
  try {
    let editing = true;
    typedWords(SHELL, () => editing);
    const fire = (type: string, e: object) => {
      const event = { isTrusted: true, target: body, ...e };
      for (const h of listeners[type]) h(event);
      return event as { stopped?: boolean };
    };
    const key = (text: string | null, inputType = "insertText", more = {}) => fire("beforeinput", { inputType, text, ...more });
    const port = (from: object, origin: string, more = {}) =>
      fire("message", { source: from, origin, data: { type: "erga-typed" }, ports: [{ got: said }], ...more });

    // No port yet, and none from another window, another origin, or a script's own event.
    key("a");
    expect(port({}, SHELL).stopped).toBeUndefined();
    expect(port(shell, "https://pages.example").stopped).toBeUndefined();
    expect(port(shell, SHELL, { isTrusted: false }).stopped).toBeUndefined();
    key("b");
    expect(said).toEqual([]);
    // The window's port: the page's scripts never see the message that brings it.
    expect(port(shell, SHELL).stopped).toBe(true);

    key("H");
    key("i", "insertReplacementText");
    key(null, "insertParagraph");
    key(null, "insertLineBreak");
    fire("compositionend", { data: "né" });
    fire("pointerdown", {});
    for (const k of ["Enter", "ArrowUp", "Home", "End", "PageDown"]) fire("keydown", { key: k });
    key(null, "deleteContentBackward");
    key(null, "deleteWordBackward");
    key(null, "deleteByCut");
    key(null, "historyUndo");
    fire("keydown", { key: "z", metaKey: true });
    fire("keydown", { key: "Z", ctrlKey: true, shiftKey: true });
    fire("keydown", { key: "y", ctrlKey: true });
    const typed = (text: string) => ({ typed: text });
    expect(said).toEqual([
      ...["H", "i", "\n", "\n", "né", "\n"].map(typed),
      ...Array(5).fill(typed("\n")),
      { erased: "one" },
      ...Array(6).fill({ erased: "more" }),
    ]);

    // Not the person's keys: a script's event, a key elsewhere than the text, one while a composition runs or while
    // the page isn't edited; a paste (its words are not typed); a letter with AltGr; a plain letter's keydown.
    said.length = 0;
    key("x", "insertText", { isTrusted: false });
    key("x", "insertText", { target: {} });
    key("x", "insertText", { isComposing: true });
    key("x", "insertFromPaste");
    fire("pointerdown", { isTrusted: false });
    fire("keydown", { key: "Enter", isTrusted: false });
    fire("keydown", { key: "z", ctrlKey: true, altKey: true });
    fire("keydown", { key: "z" });
    fire("compositionend", { data: "x", isTrusted: false });
    editing = false;
    key("x");
    fire("compositionend", { data: "x" });
    expect(said).toEqual([]);
  } finally {
    for (const [k, desc] of saved)
      if (desc) Object.defineProperty(globalThis, k, desc);
      else Reflect.deleteProperty(globalThis, k);
  }
});
