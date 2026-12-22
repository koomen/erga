// The menus at the caret. The "/" menu: "/" typed at the start of an empty paragraph opens a small menu of blocks at
// the caret (a heading, a list, a to-do, a quote, a code block, a table, an image, a divider). The letters typed after
// the "/" filter it, the arrow keys and Enter (or a click) choose, and Esc closes it: the "/" stays as text, and the
// menu stays closed until the paragraph is no longer a "/" and letters alone. The editor says what the paragraph holds
// (EditorMarkdown.slashText) and makes the block (slashBlock). Each item shows its Markdown at the right, for the next
// time.
// The "@" list: "@" and letters typed in the text open the comment box's list (shared/browser/mention-state.ts): the
// agent, then the document's editors, which the server gives (the tool mention_people, through the shell). The letters
// filter it; the arrow keys, Enter or Tab (or a click) pick, and Esc closes it. A pick puts the comment box's mention
// in the text ("@agent", "@[login]"), and opens a new comment on it, whose box starts with it (comments.ts), as an
// "@agent" typed whole by hand does.
// Both draw in one shadow root of their own on the page, in the controls' look: under the caret, or over it where
// there is more room, never under the on-screen keyboard or the editor's row of tools on a phone.

import type { People, Slash, SlashKind, TextEditor } from "../../../../contracts/page/editor";
import { KEPT, LOOK } from "../../../../shared/browser/look";
import * as mentions from "../../../../shared/browser/mention-state";
import { TOP_ROOM } from "../../../../shared/browser/top-room";

export const SLASH_ITEMS: readonly { kind: SlashKind; label: string; hint: string }[] = [
  { kind: "heading", label: "Heading", hint: "##" },
  { kind: "list", label: "List", hint: "-" },
  { kind: "todo", label: "To-do", hint: "[ ]" },
  { kind: "quote", label: "Quote", hint: ">" },
  { kind: "code", label: "Code", hint: "```" },
  { kind: "table", label: "Table", hint: "3 × 3" },
  { kind: "image", label: "Image", hint: "file" },
  { kind: "divider", label: "Divider", hint: "---" },
];

/** The items whose name starts with the letters typed after the "/". */
export const slashItems = (filter: string) =>
  SLASH_ITEMS.filter((i) => i.label.toLowerCase().replace("-", "").startsWith(filter.toLowerCase().replace("-", "")));

const STYLE = `
:host { all: initial; }
${LOOK}
[hidden] { display: none !important; }
ul { position: fixed; z-index: 2147483646; list-style: none; margin: 0; padding: 4px; width: 190px; box-sizing: border-box; overflow-y: auto; overscroll-behavior: contain; background: var(--bg);
  border: 1px solid var(--panel-border); border-radius: 10px; box-shadow: var(--shadow); font: 13px/1.3 var(--font); color: var(--fg); }
#mentions { width: auto; min-width: 190px; max-width: 280px; }
li { display: flex; justify-content: space-between; gap: 8px; padding: 5px 8px; border-radius: 6px; cursor: pointer; -webkit-tap-highlight-color: transparent; overflow-wrap: anywhere; }
@media (pointer: coarse) {
  ul { width: 220px; font-size: 15px; }
  #mentions { min-width: 220px; }
  li { padding: 10px 10px; }
  li span { font-size: 12px; }
}
li.on { background: color-mix(in srgb, var(--chrome) 18%, transparent); }
li span { color: var(--soft); font: 11px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace; flex: none; }
#mentions li span { font: 11px/1.6 var(--font); }
`;

type Item = { label: string; hint: string; kind?: SlashKind };

/**
 * The menus on the page in `win`. `choose`: the block chosen in the "/" menu. `people`: the editors, from the server.
 * `editor`: what the caret's paragraph holds, and the mention's edit. `zoom`: the level the viewer draws the page at.
 */
export function mountSlash(
  win: Window,
  o: {
    zoom: () => number;
    choose: (kind: SlashKind) => void;
    handle?: string;
    people: () => Promise<People>;
    mentioned: (at: { from: number; to: number }) => void;
    editor: Pick<TextEditor, "slashText" | "mentionText" | "mention">;
  }
): Slash {
  const doc = win.document;
  const host = doc.createElement("erga-slash");
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>${STYLE}</style><div class="c" id="c"><ul id="menu" role="listbox" aria-label="Insert a block" hidden></ul><ul id="mentions" role="listbox" aria-label="Mentions" hidden></ul></div>`;
  doc.documentElement.append(host);
  for (const type of KEPT) root.addEventListener(type, (e) => e.stopPropagation());
  const box = root.getElementById("c")!,
    menu = root.getElementById("menu")!,
    list = root.getElementById("mentions")!;
  /** What shows: the items, and which is chosen; null while closed. `dismissed`: Esc closed it for this "/". */
  let shown: { items: typeof SLASH_ITEMS; at: number } | null = null,
    dismissed = false;
  let people = mentions.initial,
    picking = false;

  /** A menu at the caret: under it, or over it where there is more room. */
  function draw(ul: HTMLElement, items: readonly Item[] | null, at: number) {
    ul.hidden = !items?.length;
    if (!items?.length) return;
    ul.replaceChildren(
      ...items.map((item, i) => {
        const li = doc.createElement("li");
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", String(i == at));
        li.dataset.index = String(i);
        if (item.kind) li.dataset.kind = item.kind;
        li.classList.toggle("on", i == at);
        li.append(item.label, Object.assign(doc.createElement("span"), { textContent: item.hint }));
        return li;
      })
    );
    const z = o.zoom();
    host.style.zoom = String(1 / z);
    const sel = doc.getSelection();
    const r = sel?.rangeCount ? sel.getRangeAt(0).getBoundingClientRect() : null;
    if (!r) return;
    ul.style.maxHeight = "";
    const height = ul.offsetHeight,
      below = r.bottom * z + 6;
    // The window's part in sight: over the on-screen keyboard, and over the editor's row of tools on a phone.
    const vv = win.visualViewport,
      dock = doc.querySelector("erga-controls")?.shadowRoot?.getElementById("dock");
    const floor =
      Math.min(vv ? vv.offsetTop + vv.height : win.innerHeight, dock && !dock.hidden ? dock.getBoundingClientRect().top : Infinity) * z;
    ul.style.left = Math.max(8, Math.min(win.innerWidth * z - ul.offsetWidth - 8, r.left * z)) + "px";
    // Under the caret; over it where it has more room there. Never under the viewer's bars at the top: with less
    // room than it needs, it is as high as the room, and scrolls.
    const roomBelow = floor - 8 - below,
      roomAbove = r.top * z - 6 - ((vv?.offsetTop ?? 0) + TOP_ROOM) * z;
    const up = height > roomBelow && roomAbove > roomBelow;
    const room = Math.max(96, up ? roomAbove : roomBelow);
    ul.style.maxHeight = `${room}px`;
    ul.style.top = (up ? r.top * z - 6 - Math.min(height, room) : below) + "px";
    const on = ul.querySelector<HTMLElement>(".on");
    if (on) ul.scrollTop = Math.max(on.offsetTop + on.offsetHeight + 4 - ul.clientHeight, Math.min(ul.scrollTop, on.offsetTop - 4));
  }

  const drawSlash = () => draw(menu, shown?.items ?? null, shown?.at ?? 0);
  const drawMentions = () =>
    draw(
      list,
      people.kind == "open" ? people.options.map((c) => ({ label: "@" + c.login, hint: mentions.ROLE[c.role] })) : null,
      people.kind == "open" ? people.index : 0
    );

  function pick(kind: SlashKind) {
    shown = null;
    drawSlash();
    o.choose(kind);
  }

  function suggest(e: mentions.Event) {
    const { state, effect } = mentions.step(people, e);
    if (state === people) return;
    people = state;
    drawMentions();
    if (effect?.do == "read") {
      const request = effect.request;
      o.people().then(
        (p) => suggest({ type: "loaded", request, people: p }),
        () => suggest({ type: "loaded", request, people: [] })
      );
    } else if (effect?.do == "insert") {
      // (The pick is an edit too: its update must not open the list again on the name just put in.)
      picking = true;
      try {
        const at = o.editor.mention(effect.end - effect.start, effect.text);
        if (at) o.mentioned(at);
      } finally {
        picking = false;
      }
    }
  }

  for (const ul of [menu, list]) ul.addEventListener("mousedown", (e) => e.preventDefault());
  menu.addEventListener("click", (e) => {
    const i = (e.target as Element).closest<HTMLElement>("li")?.dataset.index;
    if (shown && i != null) pick(shown.items[Number(i)].kind);
  });
  list.addEventListener("click", (e) => {
    const i = (e.target as Element).closest<HTMLElement>("li")?.dataset.index;
    if (i != null) suggest({ type: "pick", index: Number(i) });
  });

  // The keys went elsewhere (the comment's box that an "@agent" typed whole opens): the list closes.
  const blurred = () => people.kind == "open" && suggest({ type: "close" });
  win.addEventListener("blur", blurred);

  return {
    update(typed) {
      // The list opens only for text just typed, as in the comment box: never for a caret that only moved to an "@",
      // a collaborator's edit or its own pick. Once open, it follows the text, whoever changes it.
      const filter = o.editor.slashText(),
        before = people.kind == "open" || (typed && !picking) ? o.editor.mentionText() : null;
      if (filter == null) dismissed = false;
      const items = filter == null || dismissed ? [] : slashItems(filter);
      shown = items.length ? { items, at: Math.min(shown?.at ?? 0, items.length - 1) } : null;
      drawSlash();
      if (before == null) {
        if (people.kind == "open") suggest({ type: "close" });
      } else suggest({ type: "input", text: before, end: before.length, handle: o.handle });
    },
    key(e: KeyboardEvent): boolean {
      if (e.metaKey || e.ctrlKey || e.altKey) return false;
      // The "@" list, while it has a row, or waits for the editors.
      if (people.kind == "open" && (people.options.length || !people.people) && !e.shiftKey) {
        if (e.key == "Escape") suggest({ type: "close" });
        else if (e.key == "ArrowDown" || e.key == "ArrowUp") suggest({ type: "move", by: e.key == "ArrowDown" ? 1 : -1 });
        else if (e.key == "Enter" || e.key == "Tab") suggest({ type: "pick", index: people.index });
        else return false;
        return true;
      }
      if (!shown) return false;
      const n = shown.items.length;
      if (e.key == "ArrowDown" || e.key == "ArrowUp") shown = { ...shown, at: (shown.at + (e.key == "ArrowDown" ? 1 : n - 1)) % n };
      else if (e.key == "Enter" || e.key == "Tab") return (pick(shown.items[shown.at].kind), true);
      else if (e.key == "Escape") {
        dismissed = true;
        shown = null;
      } else return false;
      drawSlash();
      return true;
    },
    zoomed() {
      if (shown) drawSlash();
      if (people.kind == "open") drawMentions();
    },
    dark(on: boolean) {
      box.classList.toggle("dark", on);
    },
    remove() {
      win.removeEventListener("blur", blurred);
      host.remove();
    },
  };
}

/** Asks the person for image files (the browser's own picker): the files chosen, or none. */
export function pickImages(doc: Document): Promise<File[]> {
  return new Promise((resolve) => {
    const input = Object.assign(doc.createElement("input"), { type: "file", accept: "image/*", multiple: true });
    input.addEventListener("change", () => resolve([...(input.files ?? [])]));
    input.addEventListener("cancel", () => resolve([]));
    input.click();
  });
}
