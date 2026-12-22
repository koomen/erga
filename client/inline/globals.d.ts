// The globals shared across a document's page (inline head scripts, client/viewer/viewer.ts and client/shell/main.ts):
// the document's frame, the address with ?edit or without, the band's colour, and the editor's start.

/** The document's frame (#frame, the page on its pages origin), whether a message came from it, and sending to it. */
interface ErgaFrames {
  pages: string;
  readonly frame: HTMLIFrameElement;
  from(e: MessageEvent): boolean;
  send(m: unknown, transfer?: Transferable[]): boolean;
  /** Parent-fetch URLs fetched by the shell before the app-origin SW took control (for initial offline caching). */
  pfFetched?: { url: string; page: boolean }[];
  /** Subscribes to newly recorded parent-fetch URLs (used by keepOffline when fetches ran without an active SW controller). */
  pfWatch?(cb: (item: { url: string; page: boolean }, uncontrolled?: boolean) => void): void;
  /** The last page the frame got, as the server sent it, if it was at `path` (its pathname on the pages origin). */
  served?(path: string): string | null;
  /** The address of the page the frame shows, on its pages origin (the metas erga-pages and erga-page). */
  src(): string;
  /** How much larger than its own size the frame shows (the editor's zoom: client/viewer/zoom.ts). */
  scale(): number;
  /** Starts the frame's initial load at `url` (viewer-frame-src.ts), watched for silent network errors. */
  boot(url: string): void;
  /** Loads the page again at `query` ("" or "?..."), with its view kept: the old page shows until the new one has it. */
  reload(query: string): void;
  /** Clears this document's per-person versioned file cache (on sign-out, 401/403, or room unshare/delete). */
  clearDocCache?(): Promise<void>;
  /** Locks versioned subresource reuse for this tab after a live edit until the next live page response. */
  invalidateVer?(): void;
}

/** What the editor kept for its reload, as the page opens with it (viewer-editing-head.ts; client/shell/kept.ts keeps it). */
interface ErgaRestored {
  body: string[];
  /** Each part as it was (`html`), and the shape the server had made it in (`made`). */
  parts?: Record<string, { html: string; made: string }>;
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
/** Notes the bars' parts as made, and puts those kept across a reload in the editor back (client/inline/viewer-editing-body.ts). */
declare var ergaRestoreParts: (() => void) | undefined;
/** The shape of each of the bars' parts as the server made it for this page, by id (client/inline/viewer-editing-body.ts). */
declare var ergaMade: Record<string, string> | undefined;

interface Window {
  ergaPage?: unknown;
  ergaBuilt?: Record<string, string>;
  ergaShell?: { ready(): void; ended(): void };
  ergaLayoutEarly?: () => void;
  /** Opens the document's find bar (client/viewer/find.ts): More's Find, for a person with no ⌘F (client/common/more.ts). */
  ergaFind?: () => void;
}
