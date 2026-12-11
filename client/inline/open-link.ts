// A share link's page (/s/#<token>: server/documents/routes.ts). A browser sends no server the part after "#": this
// script sends the token in a request's body (ls, the operation an agent opens a link with too: Directory.openLink), so
// no address, log or sign-in has it, and goes on to the document's own address. Signed out (the page says who is not:
// ls is asked only as someone signed in), the same token in the body of POST /s/ opens the document to view, where the
// admins let a link open with no sign-in (server/documents/link-reader.ts); else the token waits in this tab while the
// person signs in and comes back here. An error shows in the same place.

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
  // Nobody is signed in: the link may open the document to view all the same.
  const signedOut = async () => {
    const opened = await fetch("/s/", { method: "POST", body: token })
      .then((r) => (r.ok ? (r.json() as Promise<{ address: string }>) : null))
      .catch(() => null);
    if (opened) return location.replace(opened.address);
    note.textContent = note.dataset.signIn ?? "";
    sessionStorage.setItem(KEPT, token);
    signIn.hidden = false;
  };
  if (note.dataset.signedIn == null) return void signedOut();
  runTool("ls", { document: `/s/#${token}` }).then(
    (doc) => location.replace(asUser(doc.address)),
    // (401: their sign-in ended since the page came.)
    (e: Error & { status?: number }) => (e.status == 401 ? signedOut() : void (note.textContent = e.message))
  );
}
