// For whoever may edit, at the top of a document's page (server/pages/viewer.ts, editingHead). The page holds the
// editor's shell already, inert (its styles and its controls, client/editor.html), so going into the editor fetches no
// page and waits for no stylesheet. Opened with ?edit, it starts at once, as the page parses: the shell's styles go on,
// the document's socket opens (ergaConnect: the room and the person's events on one WebSocket, whose first messages are
// the document's details and its whole text; and beside it a plain request for the same, which answers sooner), and
// the editor's script (`scripts`: it and its first chunks) is fetched.
//
// Reloaded in the editor (by hand, or for a new release), the page opens as the editor was, from its first frame: its
// layout and its controls, as the editor kept them (client/shell/main.ts, "shell"; client/live/restore.ts, under `restoreKey`).
// Only for the window's same size, and at the same address.

import { asUser } from "../common/tools";

type Kept = {
  url: string;
  at: number;
  used?: number;
  hand?: boolean;
  keep?: {
    shell?: { width: number; height: number; body: string[]; parts: NonNullable<ErgaRestored["parts"]>; style: string; html: string[] };
    editor?: ErgaRestored["editor"];
  };
};

export default function viewerEditingHead(scripts: string[], restoreKey: string): void {
  window.ergaConnect = () => {
    // The shell's socket (?events=1&shell=1&relay=1&comments=1: hello, events, presence, and relayed Yjs sync/awareness),
    // opened as the page parses. client/shell/shell-room.ts takes the socket over.
    const was = window.ergaSocket;
    if (was && was.readyState < 2) return was;
    const base = document.querySelector<HTMLMetaElement>('meta[name="erga-base"]')!.content;
    const ws: WebSocket & { early?: (string | ArrayBuffer)[] } = new WebSocket(
      (location.protocol == "https:" ? "wss://" : "ws://") + location.host + asUser(base + "/api/room?events=1&shell=1&relay=1&comments=1")
    );
    ws.binaryType = "arraybuffer";
    const early: (string | ArrayBuffer)[] = (ws.early = []);
    ws.onmessage = (e) => early.push(e.data);
    // And the editor's start, on the connection the page came on (GET /api/start: the hello, the tree and the page's
    // text, or its first part: client/shell/main.ts asks for the rest): the shell opens from it without waiting for the
    // new socket. Null: refused, or not reached. (Each other text opens as it is used: page-runtime/room/collab.ts, open.)
    const page = document.querySelector<HTMLMetaElement>('meta[name="erga-page"]')?.content;
    window.ergaStart = fetch(asUser(base + "/api/start" + (page ? "?page=" + encodeURIComponent(page) : ""))).then(
      (r) => (r.ok ? r.arrayBuffer() : null),
      () => null
    );
    return (window.ergaSocket = ws);
  };
  window.ergaShellStyle = () => {
    if (document.getElementById("erga-shell-style")) return;
    const s = (document.getElementById("erga-shell") as HTMLTemplateElement).content
      .querySelector("style")!
      .cloneNode(true) as HTMLStyleElement;
    s.id = "erga-shell-style";
    document.documentElement.dataset.theme = "light";
    document.head.append(s);
  };
  if (!ergaEditAddress()) return;
  ergaConnect();
  for (const href of scripts) document.head.append(Object.assign(document.createElement("link"), { rel: "modulepreload", href }));
  ergaShellStyle();
  try {
    const s = JSON.parse(sessionStorage.getItem(restoreKey) || "null") as Kept | null,
      me = performance.timeOrigin;
    const shell = s?.keep?.shell,
      root = document.documentElement;
    if (
      s &&
      shell &&
      s.url == location.pathname + location.search &&
      (s.used == null || s.used == me) &&
      s.at <= me + 1000 &&
      me - s.at < 60000 &&
      (!s.hand || (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type == "reload") &&
      shell.width == innerWidth &&
      shell.height == innerHeight
    ) {
      window.ergaRestored = { body: shell.body, parts: shell.parts, editor: s.keep!.editor };
      root.style.cssText += ";" + shell.style;
      root.classList.add(...shell.html);
    }
  } catch {}
}
