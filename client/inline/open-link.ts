// A share link's page (/s/#<token>: server/documents/routes.ts). A browser sends no server the part after "#": this
// script sends the token in a request's body (ls, the operation an agent opens a link with too: Directory.openLink), so
// no address, log or sign-in has it, and goes on to the document's own address. Signed out, the token waits in this tab
// while the person signs in and comes back here. An error shows in the same place.

import { asUser, runTool } from "../common/tools";

const KEPT = "erga-share-link";

export default function openLink(): void {
  const note = document.getElementById("open-link"),
    signIn = document.getElementById("open-link-sign-in");
  if (!note || !signIn) return;
  const token = location.hash.slice(1) || sessionStorage.getItem(KEPT);
  sessionStorage.removeItem(KEPT);
  // The token leaves the address at once: the address bar and the tab's history keep none (also behind a sign-in).
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  if (!token) {
    note.textContent = note.dataset.none ?? "";
    return;
  }
  runTool("ls", { document: `/s/#${token}` }).then(
    (doc) => location.replace(asUser(doc.address)),
    (e: Error & { status?: number }) => {
      note.textContent = e.status == 401 ? (note.dataset.signIn ?? "") : e.message;
      if (e.status != 401) return;
      sessionStorage.setItem(KEPT, token);
      signIn.hidden = false;
    }
  );
}
