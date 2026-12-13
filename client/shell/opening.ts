// The shell's wait for the room's hello (main.ts). A document can be slow to open: the server can wait seconds on its
// database before it answers. The page stays the reader's meanwhile, and a note by the pencil says that the editor is
// loading (client/common/start-note.ts); the wait goes on. Only the server's word that there's no such document ends it
// (404 from /api/doc when the socket is refused). A socket that never gets in says nothing either way (the browser gives
// no status for it).

import type { Hello } from "../../contracts/http/document";
import { $ } from "./shell";

/**
 * The welcome, over the page, with these paragraphs; and a Reload button, if `reload`. The editor's layer shows from
 * now on (ergaShell.ready), and the note that it loads goes (ergaShell.ended).
 */
function say(lines: string[], reload = false): void {
  const w = $("welcome");
  w.hidden = false;
  w.classList.add("blocking");
  window.ergaShell?.ready();
  window.ergaShell?.ended();
  w.innerHTML = `<div>${lines.map((l) => `<p>${l}</p>`).join("")}${reload ? `<p><button type="button" id="open-reload">Reload</button></p>` : ""}</div>`;
  if (reload) $("open-reload").addEventListener("click", () => location.reload());
}

/**
 * The room's first hello, however long it takes; null if there's none to wait for (the welcome says why):
 * `checkMissing` is called only if `hello` rejects, to distinguish a deleted/missing document (404) from a refusal.
 */
export async function awaitHello(hello: Promise<Hello>, checkMissing: () => Promise<boolean>): Promise<Hello | null> {
  const first = await hello.then(
    (h): Hello | "missing" | "refused" => h,
    () => checkMissing().then((m) => (m ? "missing" : "refused"))
  );
  if (first == "missing") say(["Nothing to edit here.", `Open one from <a href="/documents">your documents</a>.`]);
  else if (first == "refused") say(["The document didn't open: the server refused the connection."], true);
  else return first;
  return null;
}
