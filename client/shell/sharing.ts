// Share: the document with people (its owner, and its editors by name while the owner lets them: the card says who
// may not). (An agent: Connect an agent, the bar's own dialog: client/common/bars.ts.)

import { colorFor } from "../../shared/author";
import { showCopied } from "../common/copied";
import { shareList } from "../common/share-list";
import { $, type Shell } from "./shell";

export function mountSharing(shell: Shell) {
  const shareBtn = $("btn-share");
  // Share (#btn-share, the Share card): who may view or edit the document, everyone on the server, and anyone with the
  // link. Everyone who may edit the document has the card: who may not share it reads so there, and copies its link.
  // The list and its changes are client/common/share-list.ts's, as on My Documents' share dialog.
  const sharing = $("sharing");
  const org = $("sharing-org") as HTMLSelectElement;
  const orgRow = org.closest<HTMLElement>(".sharing-org")!;
  const list = shareList({
    doc: () => shell.docId,
    me: () => shell.me.user,
    people: $("sharing-list"),
    add: $("sharing-add") as HTMLFormElement,
    orgRow,
    org,
    orgName: orgRow.querySelector(".who label")!,
    orgSays: orgRow.querySelector(".who small")!,
    links: $("sharing-links"),
    status: $("sharing-status"),
    locked: $("sharing-locked"),
    editors: $("sharing-editors") as HTMLInputElement,
    shown: () => !sharing.hidden,
    look: {
      row: "share-grid",
      link: "share-grid sharing-link",
      role: "role",
      remove: { className: "remove", innerHTML: "×" },
      color: colorFor,
    },
  });
  // Who it's shared with: read once the editor is idle, again behind as the pointer or focus comes to Share, and after
  // each change. A click opens the card at once with the last answer; while it's open, a fresher one redraws it.
  let readAt = 0;
  function reread() {
    if (Date.now() - readAt < 2000) return;
    readAt = Date.now();
    void list.read().then((ok) => {
      if (!ok) readAt = 0;
    });
  }
  (window.requestIdleCallback ?? setTimeout)(reread);
  shareBtn.addEventListener("pointerenter", reread);
  shareBtn.addEventListener("focus", reread);
  // Where focus was when the card opened (the page, mostly: the Share button doesn't take it), to go back to after a copy.
  let focusBefore: Element | null = null;
  function toggleSharing(force?: boolean) {
    const open = typeof force == "boolean" ? force : !!sharing.hidden;
    if (open && sharing.hidden) focusBefore = document.activeElement;
    show(open);
  }
  function show(open = true) {
    sharing.hidden = !open;
    shareBtn.setAttribute("aria-expanded", String(open));
    if (!open) return;
    shell.chrome.cardOpened("sharing");
    list.open();
    reread();
  }
  shareBtn.addEventListener("click", () => toggleSharing());
  // Copy link: the button confirms (showCopied), then the card closes and focus goes back.
  function closeAfterCopy() {
    if (sharing.hidden) return;
    toggleSharing(false);
    if (!focusBefore || focusBefore == document.body || focusBefore instanceof HTMLIFrameElement) shell.page.focus();
    else (focusBefore as HTMLElement).focus?.();
  }
  const copyLink = $("sharing-copy");
  copyLink.addEventListener("click", async () => {
    const url = location.origin + (shell.docName?.address ?? location.pathname);
    const ok = await navigator.clipboard.writeText(url).then(
      () => true,
      () => false
    );
    if (!ok) {
      list.tell(url);
      return;
    }
    showCopied(copyLink, closeAfterCopy);
  });
  /** Its sharing changed (anyone's doing: another tab, an agent): an open card reads it again, a closed one as it opens. */
  function accessChanged() {
    readAt = 0;
    if (!sharing.hidden) reread();
  }
  return { toggleSharing, accessChanged };
}

export type Sharing = ReturnType<typeof mountSharing>;
