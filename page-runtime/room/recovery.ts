// A private copy of words whose place disappeared. Do not put these in alerts (page_log sees those),
// in the room, or into the page's HTML. Only Insert makes a normal, undoable text edit.
import type { TextEditor } from "../../contracts/page/editor";
import { CARD, KEPT, LOOK } from "../../shared/browser/look";
import { decodeEntities } from "../../shared/html";
import { readDrafts, writeDraft, type OfflineDraft } from "./kept";

const card = `<style>:host{all:initial} ${LOOK} ${CARD}
.card{bottom:60px;right:14px;border-radius:13px;padding:14px;max-width:min(300px,calc(100vw - 60px));line-height:1.45}
p{margin:5px 0 10px;color:var(--soft)}button{cursor:pointer;font:500 13px var(--font);padding:7px 10px;border-radius:8px;border:none;background:var(--bg);color:var(--fg)}
button:hover{background:var(--rule)}#insert{background:var(--fg);color:var(--bg)}
textarea{font:14px/1.4 var(--font);width:100%;box-sizing:border-box;resize:vertical;background:var(--bg);color:var(--fg);border:1px solid var(--rule);border-radius:6px;padding:7px;margin-bottom:8px}
.card:has(#body[hidden]){padding:3px} [hidden]{display:none}
</style><div class="c card" role="region" aria-label="Your offline edit" hidden>
<button id="review" hidden>Review offline edit</button>
<div id="body"><strong>Your offline edit</strong>
<p role="status"></p><textarea rows="2" readonly aria-label="Your words"></textarea>
<button id="insert">Insert at cursor</button> <button id="later">Later</button></div></div>`;

export function recovery(doc: string, user: string) {
  const name = JSON.stringify([doc, user]);
  const drafts = new Map<string, OfflineDraft>();
  const failed = new Set<string>();
  let show: (() => void) | null = null,
    stopped = false,
    box: HTMLElement | null = null;
  const keep = (path: string, source: string) => {
    if (stopped) return;
    const text = decodeEntities(source.replace(/<[^<>]*>/g, "")) || source;
    const item = { name, id: crypto.randomUUID(), path, text };
    drafts.set(item.id, item);
    void writeDraft(item, "save").then((ok) => {
      if (!ok) failed.add(item.id);
      show?.();
    });
  };
  return {
    keep,
    clear() {
      stopped = true;
      drafts.clear();
      box?.remove();
    },
    dark(on: boolean) {
      box?.classList.toggle("dark", on);
    },
    mount(editor: TextEditor, editable: () => boolean) {
      const host = document.createElement("erga-draft");
      const root = host.attachShadow({ mode: "open" });
      root.innerHTML = card;
      for (const type of KEPT) root.addEventListener(type, (e) => e.stopPropagation());
      const panel = (box = root.querySelector<HTMLElement>(".card")!);
      const field = root.querySelector("textarea")!,
        note = root.querySelector("p")!;
      const body = root.getElementById("body")!,
        review = root.getElementById("review")!;
      const expand = (on: boolean) => {
        body.hidden = !on;
        review.hidden = on;
      };
      const first = () => drafts.values().next().value;
      const draw = (show = () => {
        const item = first();
        panel.hidden = !item;
        if (!item) return;
        if (!host.isConnected) document.documentElement.append(host);
        field.value = item.text;
        note.textContent = failed.has(item.id)
          ? "Copy these words before leaving. This browser couldn't save them."
          : "The original line is gone. Your words are on this device. Click where they belong.";
      });
      root.getElementById("later")!.onclick = () => {
        expand(false);
        editor.focus();
      };
      review.onclick = () => {
        expand(true);
        field.focus();
      };
      root.getElementById("insert")!.onclick = () => {
        const item = first();
        if (!item || !editable() || editor.composing) return;
        if (!insertPassage(editor, item.text)) {
          note.textContent = "Click in an editable paragraph first.";
          return;
        }
        drafts.delete(item.id);
        void writeDraft(item, "remove");
        draw();
      };
      draw();
      void readDrafts(name).then((rows) => {
        if (stopped || show !== draw) return;
        for (const item of rows ?? []) drafts.set(item.id, item);
        draw();
      });
      return () => {
        show = box = null;
        host.remove();
      };
    },
  };
}

/** Like a plain text paste, as a single Undo step. Never overwrite the current selection. */
export function insertPassage(editor: TextEditor, text: string) {
  if (!text || editor.composing) return false;
  const { head } = editor.state.selection.main;
  editor.focus();
  return editor.insertText(text, { from: head, to: head }, "input.paste");
}
