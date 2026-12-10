// Share: the document with people (its owner only). (An agent: Connect an agent, the bar's own dialog: client/common/bars.ts.)

import { colorFor } from "../../shared/author";
import { showCopied } from "../common/copied";
import { shareList } from "../common/share-list";
import { $, type Shell } from "./shell";

export function mountSharing(shell: Shell) {
  const shareBtn = $("btn-share");
  // Share (#btn-share, the Share card): who may view or edit the document, and anyone with the link. Only its
  // owner may (the app says where, meta erga-share). The button stays for everyone else too, off, and its tip says why
  // (dimmed from the first frame: client/styles/editor.css). The list and its changes are client/common/share-list.ts's,
  // as on My Documents' share dialog.
  const sharing = $("sharing");
  const sharingAnyone = $("sharing-anyone") as HTMLSelectElement;
  const shareAt = !!document.querySelector('meta[name="erga-share"]');
  if (document.querySelector('meta[name="erga-gated"]')) {
    const sub = document.querySelector('label[for="sharing-anyone"] + small');
    if (sub) sub.textContent = "Anyone who can sign in to this server, at the document's address";
  }
  if (!shareAt) {
    shareBtn.setAttribute("aria-disabled", "true");
    shareBtn.dataset.tip = "Only the owner can share";
    shareBtn.setAttribute("aria-label", "Share: only the document's owner can share it");
  }
  const list = shareList({
    doc: () => shell.docId,
    me: () => shell.me.user,
    people: $("sharing-list"),
    add: $("sharing-add") as HTMLFormElement,
    anyone: sharingAnyone,
    anyoneSays: sharingAnyone.closest(".sharing-anyone")!.querySelector(".who small")!,
    links: $("sharing-links"),
    status: $("sharing-status"),
    shown: () => !sharing.hidden,
    look: {
      row: "share-grid",
      link: "share-grid sharing-link",
      role: "role",
      remove: { className: "remove", innerHTML: "×" },
      color: colorFor,
    },
    link(publicSharing) {
      // With link sharing off the server shares with nobody by link: the address's row goes (Copy doc link stays).
      sharingAnyone.closest(".sharing-anyone")!.classList.toggle("no-link", !publicSharing);
    },
  });
  // Who it's shared with: read once the editor is idle, again behind as the pointer or focus comes to Share, and after
  // each change. A click opens the card at once with the last answer; while it's open, a fresher one redraws it.
  let readAt = 0;
  function reread() {
    if (!shareAt || Date.now() - readAt < 2000) return;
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
    if (!shareAt) return;
    list.open();
    reread();
  }
  shareBtn.addEventListener("click", () => {
    if (shareAt) toggleSharing();
  });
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
  /** Its sharing changed (anyone's doing: another tab, an agent): an open card reads it again. */
  function accessChanged() {
    if (sharing.hidden || !shareAt) return;
    void list.read();
  }
  return { toggleSharing, accessChanged };
}

export type Sharing = ReturnType<typeof mountSharing>;
