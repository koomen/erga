// The contract between Erga's in-page room sync (page-runtime/room/) and the text editor (templates/shared/text/ui/):
// editor configuration, updates, peers, links, controls, slash menu, and the single EditorHost interface that
// replaces direct side-door imports into room sync's internals. Plain TypeScript (zero Effect).

import type { ChangeSet, EditorSelection, EditorState, SelectionRange, Transaction, TransactionSpec } from "@codemirror/state";
import type * as M from "../../shared/manuscript";
import type { Place } from "./reader";
import type { BlockType, InlineStyle, TypedSpan } from "./source";

export interface PageUpdate {
  state: EditorState;
  docChanged: boolean;
  selectionSet: boolean;
  /** The page was rendered again from scratch. */
  rendered: boolean;
  /** What changed in the document, if it did. */
  changes: ChangeSet | null;
  /** The change came from elsewhere (`applyExternal`), not from this editor. */
  remote: boolean;
}

/** A key or input that came while the editor couldn't take it (see hold, render), to apply once it can. */
export type HeldInput =
  | { key: string; code: string; shift: boolean; alt: boolean; ctrl: boolean; meta: boolean }
  | { input: string; data: string | null }
  /** A press in the page, where it was in the window: the caret goes there, for the keys after it. */
  | { click: { x: number; y: number } };

/** An agent whose edit the page plays as typing, behind its caret (page-runtime/room/marks.ts, playTyping): its name and colour. */
export interface TypingAgent {
  name: string;
  color: string;
  /** Its label at its caret while its text plays (Peer.label). */
  label?: { label: string; title: string };
}

/** Someone else in the document: their caret (and selection) as source positions. */
export interface Peer {
  key: number;
  name: string;
  color: string;
  anchor: number;
  /** The other end of their selection, if they have one. */
  head: number | null;
  agent?: boolean;
  /** An agent's label at its caret, short ("Claude Code · looking"), and the full line for its tooltip (shared/attribution.ts, agentLabel). */
  label?: { label: string; title: string };
}

export interface PageEditorConfig {
  /** The page's window: the editor runs in it, on the page as the pages origin served it (omitted in headless tests). */
  win?: Window | null;
  /** The digest of the text the page was made from (shared/page-html.ts): the editor takes the page only if its text is the same. */
  source?: string;
  state: EditorState;
  /** Where the document's relative URLs resolve, e.g. "/doc/". */
  base?: string;
  /** Run without mounting onto a browser window (for unit tests that drive editing directly on source or a fake DOM). */
  headless?: boolean;
  /**
   * For a person who may comment and not edit: the page says so (data-erga-editing="comment"), and its own script
   * shows no control that edits (`ergaEditor.editing` is false).
   */
  comment?: boolean;
  onUpdate?: (u: PageUpdate) => void;
  /** Unhandled keydowns inside the page (for app-level shortcuts). */
  onKey?: (e: KeyboardEvent) => boolean;
  /** Why something can't be done. `fix`: a request the agent can do for it (the viewer offers "Fix with agent"). */
  onNotice?: (message: string, fix?: string) => void;
  /**
   * Files dropped or pasted on the page: for source position `at` of its text, or dropped at a `point` of its window
   * that isn't the text's (the page may place them there itself: placeAt; else they have no place on it). The caller
   * gives each its path in the document's files and puts them on the page; their bytes follow.
   */
  onDropFiles?: (files: File[], to: { at: number } | { point: { x: number; y: number } | null }) => void;
  /** Files dropped or pasted that can't go in (the place takes none, the page loads again): why. */
  onDropRefused?: (why: string) => void;
  /**
   * One of the page's own edits (ergaEditor.call), on `html`: the change its API gives (its module, run in the page:
   * page-runtime/room/page-edits.ts), or why not.
   */
  pageEdit?: (
    html: string,
    edit: string,
    input: unknown
  ) => Promise<
    { changes: { from: number; to: number; insert: string }[]; caret?: { at: number; select: boolean }; still?: true } | { error: string }
  >;
  /** Checks after each change that the page shows its HTML, and logs a difference as an error (page-runtime/room/check.ts). */
  check?: boolean;
  /** Keys and input that came while the page loaded again (the shell held them), to apply first, in order. */
  held?: HeldInput[];
  /**
   * The page must be made afresh from the text (the first time, from another text; or a change it can't patch in): it
   * loads again. `view`: the text on the window's top line (its source position in the text now, and how far down the
   * window its line is), for the page that comes to show it there again (restoreView).
   */
  onReload?: (view: { pos: number; top: number } | null, reason?: string) => void;
  /**
   * The reader's place that the page before handed on (onReload's `view`, in `state`'s text): the page shows it once it
   * is made; a page that must load again before that hands it on in its turn.
   */
  view?: { pos: number; top: number } | null;
}

/**
 * The link the link bar shows: its address, its text, whether it opens in this tab, and its rectangle in the frame.
 * `inside`: a selection, or a caret with link text on both sides (not at the link's start or end).
 */
export interface LinkInfo {
  href: string;
  text: string;
  self: boolean;
  inside: boolean;
  rect: { left: number; top: number; width: number; bottom: number } | null;
}

/**
 * A change to a link (setLink): an empty url takes it off; text and self, when given, replace its own. `at` is the
 * selection the link bar opened on, which the change applies to even if the caret has moved since (a click elsewhere).
 */
export interface LinkEdit {
  url: string;
  text?: string;
  self?: boolean;
  at?: { anchor: number; head: number };
}

/** Where dragged images go: before or after a block of text (its element). */
export interface ImageSpot {
  el: Element;
  side: "before" | "after";
}

/** A block kind offered by the "/" menu (templates/shared/text/ui/slash.ts). */
export type SlashKind = "heading" | "list" | "todo" | "quote" | "code" | "table" | "image" | "divider";

/**
 * The single host seam room sync (page-runtime/room/) gives to the text editor (templates/shared/text/ui/):
 * DOM/source mapping, transactions, undo/redo, verification, and guarded listeners.
 */
export interface EditorHost {
  readonly config: PageEditorConfig;
  readonly win: Window | null;
  readonly doc: Document | null;
  readonly host: HTMLElement | null;
  readonly state: EditorState;
  readonly units: M.Unit[];
  readonly tree: M.ElementNode | null;
  readonly bound: boolean;
  readonly decoder: M.EntityDecoder;
  readonly readOnly: boolean;
  readonly rendering: boolean;
  readonly writingSelection: boolean;
  readonly told: SelectionRange | null;
  readonly typedSpan: TypedSpan;
  /** The browser owns the draft block. "changed" means its source moved on during composition. */
  composing: { el: Element | null; phase: "draft" | "changed" } | null;
  leftText: boolean;

  src(): string;
  elOf(u: M.Unit): Element | undefined;
  nodeOf(node: M.ElementNode): Element | undefined;
  /** The page's element's own in the source (nodeOf's other way). */
  sourceOf(el: Element): M.ElementNode | undefined;
  unitOf(node: Node): M.Unit | null;
  unitForEl(el: Element): M.Unit | undefined;
  runNodes(u: M.Unit): (Text | undefined)[];
  textNodes(el: Node): Text[];
  pageOwnBox(el: Element): boolean;
  pointIn(r: Range, node: Node, offset: number): number | null;
  domAtPos(pos: number, side?: number): { node: Node; offset: number } | null;
  posFromDOM(node: Node, offset: number): number | null;
  posNear(node: Node, offset: number, after: boolean): number | null;
  coordsAtPos(pos: number, side?: number): DOMRect | null;
  textRanges(from: number, to: number): Range[];
  lineAt(from: number, to: number): { el: Element; rect: DOMRect } | null;
  sameSpot(a: SelectionRange, b: SelectionRange): boolean;
  readSelection(): EditorSelection | null;
  currentSelection(): SelectionRange;
  setSelection(sel: EditorSelection): void;
  syncDOMSelection(force?: boolean): void;
  editable(on: boolean): void;
  inText(): boolean;
  focus(): void;
  hasFocus(): boolean;
  leaveText(): void;
  notify(u: Omit<PageUpdate, "state">): void;
  dispatch(spec: TransactionSpec | Transaction, undo?: "type" | "own"): void;
  undo(): boolean;
  redo(): boolean;
  hasHistory(redo?: boolean): boolean;
  verify(u: M.Unit): boolean;
  redraw(u: M.Unit, el: Element): boolean;
  showChecks(): void;
  hasFiles(e: DragEvent): boolean;
  readonly loadingAgain: string;
  onCleanup(fn: () => void): void;
  listenAsEditor(doc: Document, type: string, f: (e: Event) => void, opts?: AddEventListenerOptions | boolean): () => void;
}

/**
 * The text editor's lifecycle hooks invoked by Page (page-runtime/room/page.ts) and drag-drop (drop.ts).
 * Null on a page with an editor of its own (ergaEditor.register).
 */
export interface TextHalf {
  /** Capture the typing line before a change of block type. The returned function holds it on the new block. */
  holdLine(): ((block: Element) => void) | undefined;
  /** The page's keys, input, pointer and clipboard, from now on. */
  bind(): void;
  /** The page takes input again after a render: what it held meanwhile goes in. */
  release(): void;
  /** Where files dragged to the pointer go into the text: the source position, and the sign for it. Null: not in the text. */
  dropAt(e: DragEvent, images: boolean): { pos: number; sign: { spot: ImageSpot } | { range: Range } } | null;
}

/** The pictures of a text, for the box on a picture (templates/shared/text/ui/picture-page.ts). */
export interface PicturePage {
  /** A picture in the text (an <img> of a block's): its description and its rectangle in the frame; null for any other element. */
  pictureAt(el: Element): { alt: string; rect: { left: number; top: number; width: number; height: number; bottom: number } } | null;
  /** Gives the picture a description: null when done, or why not. */
  describePicture(el: Element, text: string): string | null;
  /** The caret just after the picture, and the keys in the text. */
  toPicture(el: Element): void;
  /** Takes the picture out of the text, as Delete on it selected does (one undo step), and gives the keys to the text: null when done, or why not. */
  deletePicture(el: Element): string | null;
}

/** What the style bar and link bar controls (templates/shared/text/ui/controls.ts) ask of the text editor. */
export interface ControlsPage {
  selectionRect(): { left: number; top: number; width: number; bottom: number } | null;
  linkAt(): LinkInfo | null;
  styleBlocker(): string | null;
  hasStyle(style: InlineStyle): boolean;
  blockType(): BlockType | "mixed" | null;
  setBlockType(to: BlockType): string | null;
  selectedText(): string;
  toggleStyle(style: InlineStyle): string | null;
  clearStyles(): string | null;
  setLink(edit: LinkEdit): string | null;
  /** The pictures of the text, for the box on a picture: loaded at the first click on one (picture-page.ts). */
  pictures(): Promise<PicturePage>;
  readonly state: { selection: { main: { anchor: number; head: number } } };
  focus(): void;
  /** For the dock: the keys the text has, the caret's place, and what its buttons do. */
  readonly hasFocus: boolean;
  /** A keyboard composes a word (an IME): its letters are on the page, not yet in the text. */
  readonly composing: boolean;
  coordsAtPos(pos: number): { top: number; bottom: number } | null;
  textRanges(from: number, to: number): Range[];
  lineAt(from: number, to: number): { el: Element; rect: DOMRect } | null;
  styleKey(style: InlineStyle): void;
  styleOn(style: InlineStyle): boolean;
  indentItem(out: boolean): boolean;
  undo(): boolean;
  redo(): boolean;
  hasHistory(redo?: boolean): boolean;
  styleStop(): string | null;
  canIndent(out: boolean): boolean;
  leaveText(): void;
}

/** The text editor attached to a Page via EditorHost (templates/shared/text/ui/editor.ts). */
export interface TextEditor extends TextHalf, ControlsPage {
  leaveTable(): boolean;
  selectionNow(): { from: number; to: number };
  syncDOMSelection(force?: boolean): void;
  insertText(text: string, range: { from: number; to: number } | null, userEvent?: string): boolean;
  replaceRange(from: number, to: number, text: string, userEvent: string): boolean;
  deleteChar(forward: boolean): boolean;
  enter(shift: boolean): boolean;
  slashText(): string | null;
  slashBlock(kind: SlashKind): number | false;
  /** The "@" list (slash.ts): the caret's paragraph's text before the caret, when it ends in "@" and letters typed in the text; else null. */
  mentionText(): string | null;
  /**
   * Puts `text` and a space (none before a space or a stop) in place of the `back` characters before the caret. Where
   * `text` is then in the source; null: it could not go in.
   */
  mention(back: number, text: string): { from: number; to: number } | null;
  handOver(): void;
  held(): HeldInput[];
  insertFiles(at: number, items: { href: string; name: string; image: boolean; width?: number; height?: number }[]): boolean;
}

/** The mounted style bar, link bar, and notice controls (templates/shared/text/ui/controls.ts). */
export interface Controls {
  queue(): void;
  hide(): void;
  openLink(): void;
  closeLink(): void;
  explain(message: string): void;
  waiting(agents: string[] | null, showNow?: () => void): void;
  lift(px: number): void;
  corners(left: number, right: number): void;
  dark(on: boolean): void;
  readonly linking: string | null;
  readonly menu: boolean;
  closeMenu(): void;
  pressed(): void;
  released(): void;
  remove(): void;
}

/** The editors to mention with "@" (the tool mention_people), for the "@" list (shared/browser/mention-state.ts). */
export type People = readonly { login: string; role: "owner" | "editor" }[];

/** The mounted "/" block menu and "@" list (templates/shared/text/ui/slash.ts). */
export interface Slash {
  /** The caret moved or the text changed (`typed`: by the person, here). */
  update(typed: boolean): void;
  /** A key pressed on the page: a menu's own (the arrows, Enter, Tab, Esc) while one is open. Whether it took it. */
  key(e: KeyboardEvent): boolean;
  /** The shell's zoom changed: the menu goes to the caret again, at its own size. */
  zoomed(): void;
  dark(on: boolean): void;
  remove(): void;
}

/** Hooks room sync passes to drawCaret (templates/shared/text/ui/caret.ts) so caret stays decoupled from room sync. */
export interface CaretHooks {
  watchMoves(doc: Document, win: Window & typeof globalThis, moved: () => void): () => void;
  listenAsEditor(doc: Document, type: string, f: (e: Event) => void, opts?: AddEventListenerOptions | boolean): () => void;
}

/** The dynamically imported text editor bundle (templates/shared/text/ui/text.ts), loaded lazily by page-runtime/room/frame.ts. */
export interface TextRuntime {
  createTextEditor(host: EditorHost): TextEditor;
  mountControls(
    win: Window,
    page: ControlsPage,
    o: { place: () => Place | null; zoom: () => number; comment: () => void; writing: () => boolean }
  ): Controls;
  /** The "/" menu and the "@" list (slash.ts), loaded once the editor takes typing: none of what it needs before. */
  menus(): Promise<SlashRuntime>;
  drawCaret(win: Window & typeof globalThis, zoom: () => number, hooks: CaretHooks): () => void;
}

/** The "/" menu's script (templates/shared/text/ui/slash.ts), loaded after the editor's (TextRuntime.menus). */
export interface SlashRuntime {
  mountSlash(
    win: Window,
    o: {
      zoom: () => number;
      choose: (kind: SlashKind) => void;
      handle?: string;
      people: () => Promise<People>;
      /** A mention picked went in, here in the source: a new comment on it (comments.ts). */
      mentioned: (at: { from: number; to: number }) => void;
      editor: Pick<TextEditor, "slashText" | "mentionText" | "mention">;
    }
  ): Slash;
  pickImages(doc: Document): Promise<File[]>;
}
