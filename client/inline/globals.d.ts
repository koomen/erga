// The globals shared across a document's page (inline head scripts, client/viewer/viewer.ts and client/shell/main.ts):
// the document's frame, the address with ?edit or without, the band's colour, and the editor's start.

/** The document's frame (#frame, the page on its pages origin), whether a message came from it, and sending to it. */
interface ErgaFrames {
  pages: string;
  readonly frame: HTMLIFrameElement;
  readonly wasOffline: boolean;
  from(e: MessageEvent): boolean;
  send(m: unknown): void;
  /** The address of the page the frame shows, on its pages origin (the metas erga-pages and erga-page). */
  src(): string;
  /** How much larger than its own size the frame shows (the editor's zoom: client/viewer/zoom.ts). */
  scale(): number;
  /** Initial frame load from viewer-frame-src.ts (with fresh-pass check and cookie-less /erga-boot routing). */
  boot(token: string, editing: boolean, offline: boolean): void;
  /** Loads the page again at `query` ("" or "?..."), with its view kept: the old page shows until the new one has it. */
  reload(query: string): void;
  /** Replaces the frame's location with `url` (refreshing the pass first when stale or in cookie-less mode). */
  open(url: string): void;
  /** Recovers a live viewer whose frame got 403 (refused): mints a fresh pass and re-opens `path` without reloading the tab. */
  recover(path?: string): Promise<"recovered" | "reload" | "offline">;
}

/** What the editor kept for its reload, as the page opens with it (viewer-editing-head.ts; client/shell/main.ts keeps it). */
interface ErgaRestored {
  body: string[];
  parts?: Record<string, string>;
  editor?: { mode?: string };
}

declare var ergaFrames: ErgaFrames;
/** Whether the page's address has ?edit. */
declare var ergaEditAddress: () => boolean;
/** `path` with ?edit, or without (`on`), the rest of the address's query kept. */
declare var ergaWithEdit: (path: string, on: boolean) => string;
/** The address of the page shown now: the document's, and its page's. */
declare var ergaPageAddress: () => string;
/** Shows `path` as the page shown (the meta erga-page, its one owner): the address and its entry follow (client/viewer/nav.ts). */
declare var ergaShowPage: (path: string) => void;
/** Sets the band's colour, or the one remembered for document `id`, and the controls' tone to suit; answers the tone. */
declare var ergaBand: (id: string, color?: string) => string;
/** The document's socket, opening (or open). */
declare var ergaConnect: () => WebSocket;
/** The editor's styles, on the page. */
declare var ergaShellStyle: () => void;
/** The editor's controls, on the page (inert until its code runs). */
declare var ergaControls: () => HTMLElement;
declare var ergaRestored: ErgaRestored | undefined;
/** Puts the bars' parts kept across a reload in the editor back (client/inline/viewer-editing-body.ts). */
declare var ergaRestoreParts: (() => void) | undefined;
